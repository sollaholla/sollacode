import Foundation

/// Clearing a chat in Spark hides what came before that moment, on this phone
/// only. The computer keeps every message; Solla Code still shows them.
enum ClearedChats {
    static let allKey = "spark.cleared.all"
    /// Launch argument (`-SparkClearAllChats YES`) that clears every chat as the
    /// app starts, for setting a phone up from a Mac with `devicectl`.
    static let clearAllArgument = "SparkClearAllChats"

    static func key(environmentId: String, threadId: String) -> String {
        "spark.cleared.\(environmentId).\(threadId)"
    }

    /// The moment before which a chat shows nothing, if it was ever cleared.
    static func cutoff(environmentId: String, threadId: String, defaults: UserDefaults = .standard) -> Date? {
        let all = defaults.object(forKey: allKey) as? Date
        let one = defaults.object(forKey: key(environmentId: environmentId, threadId: threadId)) as? Date
        return [all, one].compactMap { $0 }.max()
    }

    static func clear(environmentId: String, threadId: String, at date: Date = .now, defaults: UserDefaults = .standard) {
        defaults.set(date, forKey: key(environmentId: environmentId, threadId: threadId))
    }

    static func clearAll(at date: Date = .now, defaults: UserDefaults = .standard) {
        defaults.set(date, forKey: allKey)
    }

    /// The items from the cutoff on, and whether any were older: once a page
    /// reaches the cutoff there is nothing earlier worth loading.
    static func visible<Item>(_ items: [Item], date: (Item) -> Date, after cutoff: Date?) -> (kept: [Item], reachedCutoff: Bool) {
        guard let cutoff else { return (items, false) }
        let kept = items.filter { date($0) >= cutoff }
        return (kept, kept.count < items.count)
    }
}
