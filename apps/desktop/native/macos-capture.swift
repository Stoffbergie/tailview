import AppKit
import CoreImage
import CoreMedia
import Foundation
import ScreenCaptureKit

struct EncodedRect: Encodable {
  let x: Int
  let y: Int
  let width: Int
  let height: Int
  let mime: String
  let data: String
}

struct EncodedFrame: Encodable {
  let type: String
  let frameId: Int
  let width: Int
  let height: Int
  let capturedAt: Int64
  let keyframe: Bool
  let rects: [EncodedRect]
}

final class CaptureOutput: NSObject, SCStreamOutput {
  private let context = CIContext()
  private let encoder = JSONEncoder()
  private var frameId = 0
  private let maxTileSize = 192
  private let maxMessageBytes = 180_000

  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of outputType: SCStreamOutputType) {
    guard outputType == .screen, sampleBuffer.isValid, let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else {
      return
    }

    guard isCompleteFrame(sampleBuffer) else { return }

    let width = CVPixelBufferGetWidth(pixelBuffer)
    let height = CVPixelBufferGetHeight(pixelBuffer)
    let keyframe = frameId % 120 == 0
    let dirtyRects = keyframe ? [CGRect(x: 0, y: 0, width: width, height: height)] : rects(from: sampleBuffer, width: width, height: height)
    let tiledRects = tiles(for: dirtyRects, width: width, height: height)
    guard !tiledRects.isEmpty else {
      frameId += 1
      return
    }

    let image = CIImage(cvPixelBuffer: pixelBuffer)
    let encodedRects = tiledRects.compactMap { rect -> EncodedRect? in
      let bounded = clamp(rect, width: width, height: height)
      guard bounded.width > 0, bounded.height > 0 else { return nil }
      guard let cgImage = context.createCGImage(image, from: bounded) else { return nil }
      let rep = NSBitmapImageRep(cgImage: cgImage)
      guard let data = rep.representation(using: .jpeg, properties: [.compressionFactor: 0.72]) else { return nil }
      return EncodedRect(
        x: Int(bounded.origin.x),
        y: Int(bounded.origin.y),
        width: Int(bounded.width),
        height: Int(bounded.height),
        mime: "image/jpeg",
        data: data.base64EncodedString()
      )
    }

    var chunk: [EncodedRect] = []
    var chunkBytes = 0
    var firstChunk = true
    for rect in encodedRects {
      let rectBytes = rect.data.utf8.count + 128
      if !chunk.isEmpty && chunkBytes + rectBytes > maxMessageBytes {
        emitFrame(width: width, height: height, keyframe: keyframe && firstChunk, rects: chunk)
        firstChunk = false
        chunk = []
        chunkBytes = 0
      }
      chunk.append(rect)
      chunkBytes += rectBytes
    }
    if !chunk.isEmpty {
      emitFrame(width: width, height: height, keyframe: keyframe && firstChunk, rects: chunk)
    }
  }

  private func isCompleteFrame(_ sampleBuffer: CMSampleBuffer) -> Bool {
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let rawStatus = attachments.first?[.status] as? Int,
      let status = SCFrameStatus(rawValue: rawStatus)
    else {
      return false
    }
    return status == .complete
  }

  private func rects(from sampleBuffer: CMSampleBuffer, width: Int, height: Int) -> [CGRect] {
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
      let value = attachments.first?[.dirtyRects]
    else {
      return [CGRect(x: 0, y: 0, width: width, height: height)]
    }

    if let rects = value as? [CGRect] {
      return rects
    }
    if let values = value as? [NSValue] {
      return values.map { $0.rectValue }
    }
    return [CGRect(x: 0, y: 0, width: width, height: height)]
  }

  private func clamp(_ rect: CGRect, width: Int, height: Int) -> CGRect {
    let x = max(0, min(CGFloat(width), floor(rect.origin.x)))
    let y = max(0, min(CGFloat(height), floor(rect.origin.y)))
    let maxWidth = CGFloat(width) - x
    let maxHeight = CGFloat(height) - y
    return CGRect(
      x: x,
      y: y,
      width: max(0, min(maxWidth, ceil(rect.width))),
      height: max(0, min(maxHeight, ceil(rect.height)))
    )
  }

  private func tiles(for rects: [CGRect], width: Int, height: Int) -> [CGRect] {
    var out: [CGRect] = []
    for rect in rects {
      let bounded = clamp(rect, width: width, height: height)
      let minX = Int(bounded.minX)
      let minY = Int(bounded.minY)
      let maxX = Int(bounded.maxX)
      let maxY = Int(bounded.maxY)
      var y = minY
      while y < maxY {
        var x = minX
        while x < maxX {
          out.append(CGRect(
            x: x,
            y: y,
            width: min(maxTileSize, maxX - x),
            height: min(maxTileSize, maxY - y)
          ))
          x += maxTileSize
        }
        y += maxTileSize
      }
    }
    return out
  }

  private func emitFrame(width: Int, height: Int, keyframe: Bool, rects: [EncodedRect]) {
    let frame = EncodedFrame(
      type: "patch-frame",
      frameId: frameId,
      width: width,
      height: height,
      capturedAt: Int64(Date().timeIntervalSince1970 * 1000),
      keyframe: keyframe,
      rects: rects
    )
    if let data = try? encoder.encode(frame) {
      FileHandle.standardOutput.write(data)
      FileHandle.standardOutput.write(Data([0x0A]))
    }
    frameId += 1
  }
}

var activeStream: SCStream?
var activeOutput: CaptureOutput?

Task {
  do {
    let content = try await SCShareableContent.current
    guard let display = content.displays.first else {
      FileHandle.standardError.write(Data("No display available\n".utf8))
      Foundation.exit(1)
    }

    let configuration = SCStreamConfiguration()
    configuration.width = display.width
    configuration.height = display.height
    configuration.pixelFormat = kCVPixelFormatType_32BGRA
    configuration.minimumFrameInterval = CMTime(value: 1, timescale: 60)
    configuration.queueDepth = 3
    configuration.showsCursor = true

    let filter = SCContentFilter(display: display, excludingWindows: [])
    let output = CaptureOutput()
    let stream = SCStream(filter: filter, configuration: configuration, delegate: nil)
    activeOutput = output
    activeStream = stream
    try stream.addStreamOutput(output, type: .screen, sampleHandlerQueue: DispatchQueue(label: "tailview.capture"))
    try await stream.startCapture()
  } catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    Foundation.exit(1)
  }
}

dispatchMain()
