import Foundation
import Security
import UIKit

/// A one-time pairing code, read from the QR in Settings › Spark or a pasted link.
struct PairingLink: Equatable {
    let host: URL
    let token: String

    /// Accepts `spark://pair?host=<origin>&token=<code>` and Solla Code's own
    /// `https://<host>/pair#token=<code>` connection links.
    static func parse(_ raw: String) -> PairingLink? {
        let text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard let url = URL(string: text), let scheme = url.scheme?.lowercased() else { return nil }
        if scheme == "spark" {
            let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
            guard let hostValue = items.first(where: { $0.name == "host" })?.value,
                  let token = items.first(where: { $0.name == "token" })?.value, !token.isEmpty,
                  let host = origin(of: hostValue) else { return nil }
            return PairingLink(host: host, token: token)
        }
        guard scheme == "https" || scheme == "http", let host = origin(of: text) else { return nil }
        let fragment = url.fragment ?? ""
        let fromFragment = URLComponents(string: "?" + fragment)?.queryItems?.first(where: { $0.name == "token" })?.value
        let fromQuery = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems?.first(where: { $0.name == "token" })?.value
        guard let token = fromFragment ?? fromQuery, !token.isEmpty else { return nil }
        return PairingLink(host: host, token: token)
    }

    /// `https://host[:port]/`, without path, query or credentials.
    static func origin(of value: String) -> URL? {
        guard let url = URL(string: value), let scheme = url.scheme?.lowercased(),
              scheme == "https" || scheme == "http", let host = url.host, url.user == nil else { return nil }
        var components = URLComponents()
        components.scheme = scheme
        components.host = host
        components.port = url.port
        components.path = "/"
        return components.url
    }
}

enum Pairing {
    /// Trades the one-time code for this phone's own long-lived token and
    /// learns which computer it is.
    static func pair(_ link: PairingLink, session: URLSession = .shared) async throws -> (Connection, String) {
        var request = URLRequest(url: link.host.appending(path: "oauth/token"))
        request.httpMethod = "POST"
        request.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
        let fields: [(String, String)] = [
            ("grant_type", "urn:ietf:params:oauth:grant-type:token-exchange"),
            ("subject_token", link.token),
            ("subject_token_type", "urn:t3:params:oauth:token-type:environment-bootstrap"),
            ("requested_token_type", "urn:ietf:params:oauth:token-type:access_token"),
            ("client_label", "Spark on \(UIDevice.current.name)"),
            ("client_device_type", "mobile"),
            ("client_os", "iOS"),
        ]
        request.httpBody = fields.map { "\($0.0)=\($0.1.formEscaped)" }.joined(separator: "&").data(using: .utf8)
        request.timeoutInterval = 20

        let data: Data
        let response: URLResponse
        do {
            (data, response) = try await session.data(for: request)
        } catch {
            throw SparkError.unreachable("Can't reach \(link.host.host ?? "your computer"). Check that Tailscale is on.")
        }
        guard let http = response as? HTTPURLResponse else { throw SparkError.unreachable("No answer from your computer.") }
        guard http.statusCode == 200 else {
            throw SparkError.server("That code was used or has expired. Show a new one in Settings › Spark.")
        }
        struct TokenResult: Decodable { let access_token: String }
        let token = try JSONDecoder().decode(TokenResult.self, from: data).access_token

        let (descriptorData, _) = try await session.data(from: link.host.appending(path: ".well-known/t3/environment"))
        let descriptor = try JSONDecoder().decode(EnvironmentDescriptor.self, from: descriptorData)
        return (Connection(id: descriptor.environmentId, label: descriptor.label, baseURL: link.host, pairedAt: .now), token)
    }
}

private extension String {
    var formEscaped: String {
        var allowed = CharacterSet.alphanumerics
        allowed.insert(charactersIn: "-._~")
        return addingPercentEncoding(withAllowedCharacters: allowed) ?? self
    }
}

/// Tokens stay in the Keychain, readable only while the phone is unlocked
/// after its first unlock (so a notification reply can still send).
enum TokenStore {
    private static let service = "Spark.connection"

    static func save(_ token: String, for id: String) {
        delete(id)
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id,
            kSecValueData as String: Data(token.utf8),
            kSecAttrAccessible as String: kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly,
        ]
        SecItemAdd(query as CFDictionary, nil)
    }

    static func load(_ id: String) -> String? {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id,
            kSecReturnData as String: true,
            kSecMatchLimit as String: kSecMatchLimitOne,
        ]
        var result: AnyObject?
        guard SecItemCopyMatching(query as CFDictionary, &result) == errSecSuccess,
              let data = result as? Data else { return nil }
        return String(data: data, encoding: .utf8)
    }

    static func delete(_ id: String) {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: service,
            kSecAttrAccount as String: id,
        ]
        SecItemDelete(query as CFDictionary)
    }
}
