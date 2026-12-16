import Foundation
import SQLite3

struct MenubarSnapshotEnvelope: Decodable, Sendable {
    let generatedDate: String
    let dataRev: Int?
    let generatedAt: Double?
    let payload: MenubarPayload
}

enum SQLiteMenubarReader {
    /// Reads the materialized `menubar_snapshot` JSON directly from SQLite in read-only mode (<0.2 ms, zero Node process!).
    nonisolated static func readSnapshot(dbPath: String) -> MenubarSnapshotEnvelope? {
        guard FileManager.default.fileExists(atPath: dbPath) else { return nil }

        var db: OpaquePointer?
        let flags = SQLITE_OPEN_READONLY | SQLITE_OPEN_NOMUTEX
        let openRc = sqlite3_open_v2(dbPath, &db, flags, nil)
        guard openRc == SQLITE_OK, let handle = db else {
            if let handle = db { sqlite3_close(handle) }
            return nil
        }
        defer { sqlite3_close(handle) }

        sqlite3_busy_timeout(handle, 1000)

        var stmt: OpaquePointer?
        let sql = "SELECT value FROM meta WHERE key = 'menubar_snapshot' LIMIT 1"
        guard sqlite3_prepare_v2(handle, sql, -1, &stmt, nil) == SQLITE_OK, let prepared = stmt else {
            return nil
        }
        defer { sqlite3_finalize(prepared) }

        guard sqlite3_step(prepared) == SQLITE_ROW else { return nil }
        guard let cStr = sqlite3_column_text(prepared, 0) else { return nil }
        let byteCount = Int(sqlite3_column_bytes(prepared, 0))
        guard byteCount > 0 else { return nil }

        let data = Data(bytes: cStr, count: byteCount)
        return try? JSONDecoder().decode(MenubarSnapshotEnvelope.self, from: data)
    }
}
