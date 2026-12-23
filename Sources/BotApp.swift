import SwiftUI
import JavaScriptCore
import AVFoundation

// MARK: - Модель

struct Bot: Identifiable, Codable, Equatable {
    var id: Int64
    var token: String
    var name: String
    var username: String
    var code: String
    var avatar: Data?
}

let defaultCode = """
// Вызывается на каждое сообщение боту
function onMessage(msg) {
  if (msg.text === "/start") {
    sendMessage(msg.chat.id, "Привет! Я бот.");
  } else {
    sendMessage(msg.chat.id, "Ты написал: " + msg.text);
  }
}
"""

// MARK: - Работа в фоне (тихое аудио)

@MainActor
final class KeepAlive {
    static let shared = KeepAlive()
    private var player: AVAudioPlayer?
    private var count = 0
    private var bgTask: UIBackgroundTaskIdentifier = .invalid
    private var observing = false

    func retain() {
        count += 1
        if count == 1 { start() }
    }

    func release() {
        count = max(0, count - 1)
        if count == 0 { stop() }
    }

    private func start() {
        activate()
        if bgTask == .invalid {
            bgTask = UIApplication.shared.beginBackgroundTask { [weak self] in
                guard let self = self else { return }
                UIApplication.shared.endBackgroundTask(self.bgTask)
                self.bgTask = .invalid
            }
        }
        if !observing {
            observing = true
            NotificationCenter.default.addObserver(
                forName: AVAudioSession.interruptionNotification,
                object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.activate() }
            }
            NotificationCenter.default.addObserver(
                forName: AVAudioSession.mediaServicesWereResetNotification,
                object: nil, queue: .main) { [weak self] _ in
                Task { @MainActor in self?.activate() }
            }
        }
    }

    private func activate() {
        guard count > 0 else { return }
        let s = AVAudioSession.sharedInstance()
        try? s.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        try? s.setActive(true)
        if player == nil {
            player = try? AVAudioPlayer(data: KeepAlive.silence())
            player?.numberOfLoops = -1
        }
        player?.play()
    }

    private func stop() {
        player?.stop()
        player = nil
        try? AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        if bgTask != .invalid {
            UIApplication.shared.endBackgroundTask(bgTask)
            bgTask = .invalid
        }
    }

    private static func silence() -> Data {
        let sampleRate: UInt32 = 8000
        let dataSize = UInt32(8000 * 2)
        var d = Data()
        func u32(_ v: UInt32) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        func u16(_ v: UInt16) { withUnsafeBytes(of: v.littleEndian) { d.append(contentsOf: $0) } }
        d.append("RIFF".data(using: .ascii)!)
        u32(36 + dataSize)
        d.append("WAVE".data(using: .ascii)!)
        d.append("fmt ".data(using: .ascii)!)
        u32(16); u16(1); u16(1)
        u32(sampleRate); u32(sampleRate * 2)
        u16(2); u16(16)
        d.append("data".data(using: .ascii)!)
        u32(dataSize)
        d.append(Data(count: Int(dataSize)))
        return d
    }
}

// MARK: - Telegram API

enum TGError: LocalizedError {
    case bad
    case api(String)
    var errorDescription: String? {
        switch self {
        case .bad: return "Неверный ответ от Telegram"
        case .api(let s): return s
        }
    }
}

enum TG {
    @discardableResult
    static func call(_ token: String, _ method: String,
                     _ params: [String: Any] = [:],
                     timeout: TimeInterval = 15) async throws -> Any {
        guard let url = URL(string: "https://api.telegram.org/bot\(token)/\(method)") else {
            throw TGError.api("Неверный токен")
        }
        var req = URLRequest(url: url)
        req.httpMethod = "POST"
        req.setValue("application/json", forHTTPHeaderField: "Content-Type")
        req.httpBody = try JSONSerialization.data(withJSONObject: params)
        req.timeoutInterval = timeout
        let (data, _) = try await URLSession.shared.data(for: req)
        guard let obj = try JSONSerialization.jsonObject(with: data) as? [String: Any] else {
            throw TGError.bad
        }
        if obj["ok"] as? Bool == true { return obj["result"] as Any }
        throw TGError.api(obj["description"] as? String ?? "Ошибка Telegram")
    }

    static func avatar(token: String, userID: Int64) async -> Data? {
        do {
            let r = try await call(token, "getUserProfilePhotos", ["user_id": userID, "limit": 1]) as? [String: Any]
            guard let photos = r?["photos"] as? [[[String: Any]]],
                  let sizes = photos.first,
                  let fileID = sizes.last?["file_id"] as? String else { return nil }
            let f = try await call(token, "getFile", ["file_id": fileID]) as? [String: Any]
            guard let path = f?["file_path"] as? String,
                  let url = URL(string: "https://api.telegram.org/file/bot\(token)/\(path)") else { return nil }
            let (d, _) = try await URLSession.shared.data(from: url)
            return d
        } catch {
            return nil
        }
    }
}

// MARK: - Запуск JS-кода бота

@MainActor
final class BotRunner: ObservableObject {
    @Published var running = false
    @Published var logs: [String] = []
    private var task: Task<Void, Never>?
    private var ctx: JSContext?

    func log(_ s: String) {
        logs.append(s)
        if logs.count > 200 { logs.removeFirst(logs.count - 200) }
    }

    func start(botID: Int64, token: String, code: String) {
        guard !running else { return }
        guard let context = JSContext() else { return }

        context.exceptionHandler = { [weak self] _, e in
            let text = e?.toString() ?? "?"
            Task { @MainActor in self?.log("⚠️ " + text) }
        }

        let logBlock: @convention(block) (String) -> Void = { [weak self] s in
            Task { @MainActor in self?.log(s) }
        }
        context.setObject(unsafeBitCast(logBlock, to: AnyObject.self),
                          forKeyedSubscript: "log" as NSString)

        let sendBlock: @convention(block) (Double, String) -> Void = { [weak self] chatId, text in
            guard let chat = Int64(exactly: chatId) else { return }
            Task { @MainActor in
                do {
                    try await TG.call(token, "sendMessage", ["chat_id": chat, "text": text])
                } catch {
                    self?.log("Не отправлено: \(error.localizedDescription)")
                }
            }
        }
        context.setObject(unsafeBitCast(sendBlock, to: AnyObject.self),
                          forKeyedSubscript: "sendMessage" as NSString)

        let apiBlock: @convention(block) (String, JSValue) -> Void = { [weak self] method, params in
            let dict = params.toDictionary() as? [String: Any] ?? [:]
            Task { @MainActor in
                do {
                    try await TG.call(token, method, dict)
                } catch {
                    self?.log("Ошибка \(method): \(error.localizedDescription)")
                }
            }
        }
        context.setObject(unsafeBitCast(apiBlock, to: AnyObject.self),
                          forKeyedSubscript: "api" as NSString)

        let saveBlock: @convention(block) (String, String) -> Void = { key, value in
            UserDefaults.standard.set(value, forKey: "bd_\(botID)_\(key)")
        }
        context.setObject(unsafeBitCast(saveBlock, to: AnyObject.self),
                          forKeyedSubscript: "save" as NSString)

        let loadBlock: @convention(block) (String) -> String = { key in
            UserDefaults.standard.string(forKey: "bd_\(botID)_\(key)") ?? ""
        }
        context.setObject(unsafeBitCast(loadBlock, to: AnyObject.self),
                          forKeyedSubscript: "load" as NSString)

        context.evaluateScript(code)
        ctx = context
        running = true
        KeepAlive.shared.retain()
        log("▶️ Бот запущен")

        task = Task { [weak self] in
            var offset = 0
            while !Task.isCancelled {
                do {
                    let res = try await TG.call(
                        token, "getUpdates",
                        ["offset": offset, "timeout": 25,
                         "allowed_updates": ["message", "callback_query", "chat_join_request"]],
                        timeout: 40)
                    for u in (res as? [[String: Any]]) ?? [] {
                        if let uid = u["update_id"] as? Int { offset = uid + 1 }
                        if let msg = u["message"] as? [String: Any] {
                            self?.deliver("onMessage", msg)
                        }
                        if let cb = u["callback_query"] as? [String: Any] {
                            self?.deliver("onCallback", cb)
                        }
                        if let jr = u["chat_join_request"] as? [String: Any] {
                            self?.deliver("onJoinRequest", jr)
                        }
                    }
                } catch {
                    if Task.isCancelled { break }
                    self?.log("Ошибка сети: \(error.localizedDescription)")
                    try? await Task.sleep(nanoseconds: 3_000_000_000)
                }
            }
        }
    }

    private func deliver(_ name: String, _ obj: [String: Any]) {
        guard let context = ctx,
              let fn = context.objectForKeyedSubscript(name),
              fn.isObject else {
            log("В коде нет функции \(name)")
            return
        }
        fn.call(withArguments: [JSValue(object: obj, in: context) as Any])
    }

    func stop() {
        task?.cancel()
        task = nil
        ctx = nil
        if running {
            log("⏹ Бот остановлен")
            KeepAlive.shared.release()
        }
        running = false
    }
}

// MARK: - Хранилище

@MainActor
final class Store: ObservableObject {
    @Published var bots: [Bot] = [] { didSet { save() } }
    @Published var selectedID: Int64? {
        didSet {
            UserDefaults.standard.set(selectedID.map { String($0) }, forKey: selKey)
        }
    }
    @Published var tab = 0
    private var runners: [Int64: BotRunner] = [:]
    private let key = "bots_v1"
    private let selKey = "selected_bot_v1"

    var selected: Bot? { bots.first { $0.id == selectedID } }

    init() {
        if let d = UserDefaults.standard.data(forKey: key),
           let b = try? JSONDecoder().decode([Bot].self, from: d) {
            bots = b
        }
        if let s = UserDefaults.standard.string(forKey: selKey),
           let v = Int64(s),
           bots.contains(where: { $0.id == v }) {
            selectedID = v
        } else {
            selectedID = bots.first?.id
        }
    }

    private func save() {
        if let d = try? JSONEncoder().encode(bots) {
            UserDefaults.standard.set(d, forKey: key)
        }
    }

    func runner(for id: Int64) -> BotRunner {
        if let r = runners[id] { return r }
        let r = BotRunner()
        runners[id] = r
        return r
    }

    func add(_ bot: Bot) {
        if let i = bots.firstIndex(where: { $0.id == bot.id }) {
            bots[i].token = bot.token
            bots[i].name = bot.name
            bots[i].username = bot.username
            if bot.avatar != nil { bots[i].avatar = bot.avatar }
        } else {
            bots.append(bot)
        }
        if selectedID == nil { selectedID = bot.id }
    }

    func setCode(_ id: Int64, _ code: String) {
        if let i = bots.firstIndex(where: { $0.id == id }) { bots[i].code = code }
    }

    func showCode(of id: Int64) {
        selectedID = id
        tab = 0
    }

    func delete(at offsets: IndexSet) {
        for i in offsets {
            runners[bots[i].id]?.stop()
            runners[bots[i].id] = nil
        }
        bots.remove(atOffsets: offsets)
        if let s = selectedID, !bots.contains(where: { $0.id == s }) {
            selectedID = bots.first?.id
        }
    }
}

// MARK: - Экраны

@main
struct BotApp: App {
    @StateObject private var store = Store()

    var body: some Scene {
        WindowGroup {
            RootView().environmentObject(store)
        }
    }
}

struct RootView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        TabView(selection: $store.tab) {
            HomeView()
                .tabItem { Label("Главная", systemImage: "house") }
                .tag(0)
            SettingsView()
                .tabItem { Label("Настройки", systemImage: "gearshape") }
                .tag(1)
        }
    }
}

struct AvatarView: View {
    let bot: Bot
    var size: CGFloat = 46

    var body: some View {
        Group {
            if let d = bot.avatar, let img = UIImage(data: d) {
                Image(uiImage: img).resizable().scaledToFill()
            } else {
                ZStack {
                    Color.blue.opacity(0.2)
                    Text(String(bot.name.prefix(1)).uppercased()).font(.headline)
                }
            }
        }
        .frame(width: size, height: size)
        .clipShape(Circle())
    }
}

// Главная: редактор кода выбранного бота
struct HomeView: View {
    @EnvironmentObject var store: Store

    var body: some View {
        NavigationStack {
            if let bot = store.selected {
                BotDetailView(bot: bot, runner: store.runner(for: bot.id))
                    .id(bot.id)
            } else {
                Text("Бот не выбран.\nДобавьте или выберите бота в Настройках.")
                    .multilineTextAlignment(.center)
                    .foregroundStyle(.secondary)
                    .frame(maxWidth: .infinity, maxHeight: .infinity)
                    .navigationTitle("Bot")
            }
        }
    }
}

struct BotDetailView: View {
    @EnvironmentObject var store: Store
    let botID: Int64
    @ObservedObject var runner: BotRunner
    @State private var code: String

    init(bot: Bot, runner: BotRunner) {
        botID = bot.id
        _runner = ObservedObject(wrappedValue: runner)
        _code = State(initialValue: bot.code)
    }

    private var bot: Bot? { store.bots.first { $0.id == botID } }

    var body: some View {
        VStack(spacing: 0) {
            if let bot = bot {
                HStack(spacing: 12) {
                    AvatarView(bot: bot, size: 40)
                    VStack(alignment: .leading) {
                        Text(bot.name).bold()
                        Text("@\(bot.username)").font(.caption).foregroundStyle(.secondary)
                    }
                    Spacer()
                    Button(runner.running ? "Стоп" : "Запуск") {
                        if runner.running {
                            runner.stop()
                        } else {
                            runner.start(botID: bot.id, token: bot.token, code: code)
                        }
                    }
                    .buttonStyle(.borderedProminent)
                    .tint(runner.running ? .red : .green)
                }
                .padding()
            }

            ScrollView {
                LazyVStack(alignment: .leading, spacing: 4) {
                    ForEach(Array(runner.logs.reversed().enumerated()), id: \.offset) { _, line in
                        Text(line).font(.system(.caption, design: .monospaced))
                    }
                }
                .frame(maxWidth: .infinity, alignment: .leading)
                .padding(8)
            }
            .frame(height: 130)
            .background(Color.secondary.opacity(0.1))

            Divider()

            CodeEditor(text: $code)
        }
        .navigationTitle(bot?.name ?? "")
        .navigationBarTitleDisplayMode(.inline)
        .onChange(of: code) { newValue in
            store.setCode(botID, newValue)
        }
    }
}

// Настройки: добавить бота и выбрать бота
struct SettingsView: View {
    @EnvironmentObject var store: Store
    @State private var showAdd = false

    var body: some View {
        NavigationStack {
            List {
                Section {
                    Button {
                        showAdd = true
                    } label: {
                        HStack(spacing: 14) {
                            ZStack(alignment: .bottomTrailing) {
                                Image(systemName: "paperplane.circle.fill")
                                    .resizable()
                                    .frame(width: 40, height: 40)
                                    .foregroundStyle(.blue)
                                Image(systemName: "plus.circle.fill")
                                    .font(.system(size: 18))
                                    .foregroundStyle(.green)
                                    .background(Circle().fill(.white))
                                    .offset(x: 4, y: 4)
                            }
                            Text("Добавить бота")
                        }
                    }
                }

                if !store.bots.isEmpty {
                    Section {
                        ForEach(store.bots) { bot in
                            Button {
                                store.selectedID = bot.id
                            } label: {
                                HStack(spacing: 12) {
                                    AvatarView(bot: bot, size: 40)
                                    Text(bot.name)
                                        .foregroundStyle(.primary)
                                    Spacer()
                                    if store.selectedID == bot.id {
                                        Image(systemName: "checkmark.circle.fill")
                                            .font(.title3)
                                            .foregroundStyle(.green)
                                    }
                                }
                                .contentShape(Rectangle())
                            }
                            .contextMenu {
                                Button {
                                    store.showCode(of: bot.id)
                                } label: {
                                    Label("Посмотреть код",
                                          systemImage: "chevron.left.forwardslash.chevron.right")
                                }
                            }
                        }
                        .onDelete { store.delete(at: $0) }
                    } header: {
                        Text("Мои боты")
                    } footer: {
                        Text("Нажмите на бота, чтобы выбрать его. Зажмите, чтобы посмотреть его код. Свайп влево удаляет бота.")
                    }
                }
            }
            .navigationTitle("Настройки")
            .sheet(isPresented: $showAdd) { AddBotView() }
        }
    }
}

struct AddBotView: View {
    @EnvironmentObject var store: Store
    @Environment(\.dismiss) var dismiss
    @State private var token = ""
    @State private var busy = false
    @State private var error: String?
    @State private var existing: Bot?

    var body: some View {
        NavigationStack {
            Form {
                Section("Токен от @BotFather") {
                    TextField("123456:ABC-DEF...", text: $token)
                        .textInputAutocapitalization(.never)
                        .autocorrectionDisabled()
                }
                if let error = error {
                    Text(error).foregroundStyle(.red)
                }
                Button {
                    Task { await add() }
                } label: {
                    if busy { ProgressView() } else { Text("Добавить") }
                }
                .disabled(busy || token.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty)
            }
            .navigationTitle("Новый бот")
            .navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) {
                    Button("Отмена") { dismiss() }
                }
            }
            .alert("Этот бот уже добавлен",
                   isPresented: Binding(
                    get: { existing != nil },
                    set: { if !$0 { existing = nil } })) {
                Button("Посмотреть код") {
                    if let b = existing { store.showCode(of: b.id) }
                    existing = nil
                    dismiss()
                }
                Button("Отмена", role: .cancel) { existing = nil }
            } message: {
                Text("Бот «\(existing?.name ?? "")» с этим токеном уже есть в приложении. Открыть его текущий код?")
            }
        }
    }

    private func add() async {
        busy = true
        error = nil
        let t = token.trimmingCharacters(in: .whitespacesAndNewlines)
        do {
            guard let me = try await TG.call(t, "getMe") as? [String: Any],
                  let id = (me["id"] as? NSNumber)?.int64Value else { throw TGError.bad }

            if let ex = store.bots.first(where: { $0.id == id }) {
                existing = ex
                busy = false
                return
            }

            let avatar = await TG.avatar(token: t, userID: id)
            store.add(Bot(id: id,
                          token: t,
                          name: me["first_name"] as? String ?? "Bot",
                          username: me["username"] as? String ?? "",
                          code: defaultCode,
                          avatar: avatar))
            dismiss()
        } catch {
            self.error = error.localizedDescription
        }
        busy = false
    }
}

// MARK: - Редактор кода (без умных кавычек)

struct CodeEditor: UIViewRepresentable {
    @Binding var text: String

    func makeUIView(context: Context) -> UITextView {
        let tv = UITextView()
        tv.delegate = context.coordinator
        tv.font = UIFont.monospacedSystemFont(ofSize: 15, weight: .regular)
        tv.autocorrectionType = .no
        tv.autocapitalizationType = .none
        tv.spellCheckingType = .no
        tv.smartQuotesType = .no
        tv.smartDashesType = .no
        tv.smartInsertDeleteType = .no
        tv.backgroundColor = .clear
        tv.textContainerInset = UIEdgeInsets(top: 8, left: 6, bottom: 8, right: 6)
        tv.keyboardDismissMode = .interactive
        tv.text = text
        return tv
    }

    func updateUIView(_ tv: UITextView, context: Context) {
        context.coordinator.parent = self
        if tv.text != text { tv.text = text }
    }

    func makeCoordinator() -> Coordinator { Coordinator(self) }

    final class Coordinator: NSObject, UITextViewDelegate {
        var parent: CodeEditor
        init(_ parent: CodeEditor) { self.parent = parent }
        func textViewDidChange(_ tv: UITextView) { parent.text = tv.text }
    }
}
