import AppKit
import CoreGraphics
import Foundation

let scrollSpeed = 3.0

struct InputEvent: Decodable {
  let type: String
  let action: String?
  let x: Double?
  let y: Double?
  let button: String?
  let deltaX: Double?
  let deltaY: Double?
  let key: String?
  let modifiers: [String]?
  let text: String?
}

func scrollDelta(_ value: Double?) -> Int32 {
  let scaled = -(value ?? 0) * scrollSpeed
  if scaled > Double(Int32.max) { return Int32.max }
  if scaled < Double(Int32.min) { return Int32.min }
  return Int32(scaled.rounded())
}

let keyCodes: [String: CGKeyCode] = [
  "a": 0, "s": 1, "d": 2, "f": 3, "h": 4, "g": 5, "z": 6, "x": 7,
  "c": 8, "v": 9, "b": 11, "q": 12, "w": 13, "e": 14, "r": 15,
  "y": 16, "t": 17, "1": 18, "2": 19, "3": 20, "4": 21, "6": 22,
  "5": 23, "=": 24, "9": 25, "7": 26, "-": 27, "8": 28, "0": 29,
  "]": 30, "o": 31, "u": 32, "[": 33, "i": 34, "p": 35, "return": 36,
  "l": 37, "j": 38, "'": 39, "k": 40, ";": 41, "\\": 42, ",": 43,
  "/": 44, "n": 45, "m": 46, ".": 47, "tab": 48, "space": 49,
  "`": 50, "delete": 51, "escape": 53, "command": 55, "shift": 56,
  "capslock": 57, "option": 58, "control": 59, "rightshift": 60,
  "rightoption": 61, "rightcontrol": 62, "fn": 63, "f17": 64,
  "volumeup": 72, "volumedown": 73, "mute": 74, "f18": 79, "f19": 80,
  "f20": 90, "f5": 96, "f6": 97, "f7": 98, "f3": 99, "f8": 100,
  "f9": 101, "f11": 103, "f13": 105, "f16": 106, "f14": 107,
  "f10": 109, "f12": 111, "f15": 113, "help": 114, "home": 115,
  "pageup": 116, "forwarddelete": 117, "f4": 118, "end": 119,
  "f2": 120, "pagedown": 121, "f1": 122, "left": 123, "right": 124,
  "down": 125, "up": 126
]

func flags(_ modifiers: [String]?) -> CGEventFlags {
  var out = CGEventFlags()
  for modifier in modifiers ?? [] {
    switch modifier {
    case "shift": out.insert(.maskShift)
    case "control": out.insert(.maskControl)
    case "option": out.insert(.maskAlternate)
    case "command": out.insert(.maskCommand)
    default: break
    }
  }
  return out
}

func postPointer(_ event: InputEvent) {
  let display = CGMainDisplayID()
  let width = Double(CGDisplayPixelsWide(display))
  let height = Double(CGDisplayPixelsHigh(display))
  let point = CGPoint(x: (event.x ?? 0) * width, y: (event.y ?? 0) * height)
  let button = event.button == "right" ? CGMouseButton.right : event.button == "middle" ? CGMouseButton.center : CGMouseButton.left
  let downType = button == .right ? CGEventType.rightMouseDown : button == .center ? CGEventType.otherMouseDown : CGEventType.leftMouseDown
  let upType = button == .right ? CGEventType.rightMouseUp : button == .center ? CGEventType.otherMouseUp : CGEventType.leftMouseUp
  let dragType = button == .right ? CGEventType.rightMouseDragged : button == .center ? CGEventType.otherMouseDragged : CGEventType.leftMouseDragged
  let type: CGEventType
  switch event.action {
  case "down": type = downType
  case "up": type = upType
  case "scroll":
    let scroll = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: scrollDelta(event.deltaY), wheel2: scrollDelta(event.deltaX), wheel3: 0)
    scroll?.location = point
    scroll?.post(tap: .cghidEventTap)
    return
  default:
    type = event.action == "move" ? .mouseMoved : dragType
  }
  let cgEvent = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: point, mouseButton: button)
  cgEvent?.flags = flags(event.modifiers)
  cgEvent?.post(tap: .cghidEventTap)
}

func postKey(_ event: InputEvent) {
  guard let rawKey = event.key?.lowercased(), let keyCode = keyCodes[rawKey] ?? (rawKey.count == 1 ? keyCodes[rawKey] : nil) else {
    return
  }
  let action = event.action ?? "press"
  if action == "down" || action == "press" {
    let down = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: true)
    down?.flags = flags(event.modifiers)
    down?.post(tap: .cghidEventTap)
  }
  if action == "up" || action == "press" {
    let up = CGEvent(keyboardEventSource: nil, virtualKey: keyCode, keyDown: false)
    up?.flags = flags(event.modifiers)
    up?.post(tap: .cghidEventTap)
  }
}

func postText(_ event: InputEvent) {
  guard let text = event.text, !text.isEmpty else { return }
  let chars = Array(text.utf16)
  let down = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: true)
  chars.withUnsafeBufferPointer { buffer in
    down?.keyboardSetUnicodeString(stringLength: chars.count, unicodeString: buffer.baseAddress)
  }
  down?.post(tap: .cghidEventTap)
  let up = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: false)
  up?.post(tap: .cghidEventTap)
}

func setClipboard(_ event: InputEvent) {
  guard let text = event.text else { return }
  NSPasteboard.general.clearContents()
  NSPasteboard.general.setString(text, forType: .string)
}

let decoder = JSONDecoder()
while let line = readLine() {
  guard let data = line.data(using: .utf8), let event = try? decoder.decode(InputEvent.self, from: data) else {
    continue
  }
  switch event.type {
  case "pointer": postPointer(event)
  case "key": postKey(event)
  case "text": postText(event)
  case "clipboard": setClipboard(event)
  default: break
  }
}
