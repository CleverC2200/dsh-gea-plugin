import CoreGraphics
import Foundation
let pid = Int(CommandLine.arguments[1])!
let windows = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
let found = windows.contains { row in
    guard let owner = row[kCGWindowOwnerPID as String] as? Int,
          let layer = row[kCGWindowLayer as String] as? Int,
          let bounds = row[kCGWindowBounds as String] as? [String: Double] else { return false }
    return owner == pid && layer == 0 && (bounds["Width"] ?? 0) >= 320 && (bounds["Height"] ?? 0) >= 200
}
print(found ? "visible" : "absent")
