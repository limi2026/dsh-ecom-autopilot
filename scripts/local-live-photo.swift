#!/usr/bin/env swift
// Native macOS 0-credit Apple Live Photo generator & smart highlight cover extractor.
// Modes:
//   1) Static -> Live Photo:
//      local-live-photo <inputImage> <outVideoPath> <outPvtZipPath> [motionPreset]
//   2) Package video -> Live Photo (auto smart highlight cover or explicit --cover-time <sec>):
//      local-live-photo --package-video <inputImage> <inputVideo> <outVideoPath> <outPvtZipPath> [outCoverImagePath] [--cover-time <sec>]
//   3) Extract candidate keyframes with sharpness/highlight scores:
//      local-live-photo --extract-frames <inputVideo> <outDir> [count]
//   4) Stitch multiple Live/video clips into one seamless 3:4 HD MP4 + highlight cover:
//      local-live-photo --stitch <outMp4Path> <outCoverPath> <clip1> [clip2 ...]
//   5) Extract single HD highlight cover JPEG from a video:
//      local-live-photo --extract-cover <inputVideo> <outCoverPath>

import Foundation
import AVFoundation
import CoreImage
import CoreGraphics
import ImageIO
import UniformTypeIdentifiers

func fail(_ msg: String) -> Never {
  let err = ["ok": false, "reason": msg] as [String: Any]
  if let d = try? JSONSerialization.data(withJSONObject: err), let s = String(data: d, encoding: .utf8) {
    print(s)
  } else {
    fputs("ERROR: \(msg)\n", stderr)
  }
  exit(1)
}

func saveJPEG(_ cgImage: CGImage, to url: URL, quality: Double = 0.90, makerAppleId: String? = nil) -> Bool {
  guard let dest = CGImageDestinationCreateWithURL(url as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
    return false
  }
  var props: [CFString: Any] = [
    kCGImageDestinationLossyCompressionQuality: quality,
  ]
  if let aid = makerAppleId, !aid.isEmpty {
    props[kCGImagePropertyMakerAppleDictionary] = ["17": aid]
  }
  CGImageDestinationAddImage(dest, cgImage, props as CFDictionary)
  return CGImageDestinationFinalize(dest)
}

func downscaleCGImage(_ cgImage: CGImage, maxDim: CGFloat, ciContext: CIContext) -> CGImage {
  let w = CGFloat(cgImage.width)
  let h = CGFloat(cgImage.height)
  let longest = max(w, h)
  if longest <= maxDim { return cgImage }
  let scale = maxDim / longest
  let outW = max(2, Int((w * scale).rounded()))
  let outH = max(2, Int((h * scale).rounded()))
  let ci = CIImage(cgImage: cgImage).transformed(by: CGAffineTransform(scaleX: scale, y: scale))
  return ciContext.createCGImage(ci, from: CGRect(x: 0, y: 0, width: outW, height: outH)) ?? cgImage
}

func averageRGBA(of image: CIImage, extent: CGRect, ciContext: CIContext) -> (Double, Double, Double) {
  guard extent.width > 1, extent.height > 1 else { return (0, 0, 0) }
  let vec = CIVector(cgRect: extent)
  guard let filter = CIFilter(name: "CIAreaAverage", parameters: [
    kCIInputImageKey: image,
    kCIInputExtentKey: vec,
  ]), let outImg = filter.outputImage else {
    return (0, 0, 0)
  }
  var bitmap = [UInt8](repeating: 0, count: 4)
  ciContext.render(
    outImg,
    toBitmap: &bitmap,
    rowBytes: 4,
    bounds: CGRect(x: 0, y: 0, width: 1, height: 1),
    format: .RGBA8,
    colorSpace: CGColorSpaceCreateDeviceRGB()
  )
  return (Double(bitmap[0]) / 255.0, Double(bitmap[1]) / 255.0, Double(bitmap[2]) / 255.0)
}

/// Score a video frame for Live Photo cover quality (0..100+):
/// Combines center-weighted edge sharpness (rejects motion blur), exposure sanity,
/// and a gentle preference for stable mid-clip frames over fade-in/out edges.
func scoreFrame(_ cgImage: CGImage, timeRatio: Double, ciContext: CIContext) -> Double {
  let small = downscaleCGImage(cgImage, maxDim: 220.0, ciContext: ciContext)
  let ci = CIImage(cgImage: small)
  let ext = ci.extent
  guard ext.width > 4, ext.height > 4 else { return 0.0 }

  // 1. Exposure sanity check (penalize very dark or blown-out frames)
  let (r, g, b) = averageRGBA(of: ci, extent: ext, ciContext: ciContext)
  let luma = 0.299 * r + 0.587 * g + 0.114 * b
  var exposureFactor = 1.0
  if luma < 0.12 {
    exposureFactor = max(0.25, luma / 0.12)
  } else if luma > 0.90 {
    exposureFactor = max(0.35, (1.0 - luma) / 0.10)
  }

  // 2. Edge energy (sharpness) via CIEdges
  guard let edgeFilter = CIFilter(name: "CIEdges", parameters: [
    kCIInputImageKey: ci,
    kCIInputIntensityKey: 1.5,
  ]), let edgeImg = edgeFilter.outputImage else {
    return exposureFactor * 10.0
  }
  let (er, eg, eb) = averageRGBA(of: edgeImg, extent: ext, ciContext: ciContext)
  let globalSharp = (er + eg + eb) / 3.0

  // Center 60% crop where the hero product/hand typically resides
  let cx = ext.origin.x + ext.width * 0.20
  let cy = ext.origin.y + ext.height * 0.20
  let cw = ext.width * 0.60
  let ch = ext.height * 0.60
  let centerRect = CGRect(x: cx, y: cy, width: cw, height: ch)
  let (cr, cg, cb) = averageRGBA(of: edgeImg, extent: centerRect, ciContext: ciContext)
  let centerSharp = (cr + cg + cb) / 3.0

  let sharpScore = (centerSharp * 0.65 + globalSharp * 0.35) * 1000.0

  // 3. Gentle mid-clip stability preference (peaks around 50% of clip)
  let dist = timeRatio - 0.50
  let midBonus = 1.0 + 0.10 * exp(-(dist * dist) / 0.10)

  return (sharpScore * exposureFactor * midBonus * 10.0).rounded() / 10.0
}

func enhanceVideoStill(_ cgImage: CGImage, ciContext: CIContext) -> CGImage {
  let ci = CIImage(cgImage: cgImage)
  guard let sharpen = CIFilter(name: "CISharpenLuminance", parameters: [
    kCIInputImageKey: ci,
    kCIInputSharpnessKey: 0.28,
  ]), let outCI = sharpen.outputImage else {
    return cgImage
  }
  return ciContext.createCGImage(outCI, from: ci.extent) ?? cgImage
}

func extractFrameAt(asset: AVURLAsset, seconds: Double, exact: Bool = true) -> CGImage? {
  let gen = AVAssetImageGenerator(asset: asset)
  gen.appliesPreferredTrackTransform = true
  if exact {
    gen.requestedTimeToleranceBefore = .zero
    gen.requestedTimeToleranceAfter = .zero
  } else {
    gen.requestedTimeToleranceBefore = CMTime(seconds: 0.1, preferredTimescale: 600)
    gen.requestedTimeToleranceAfter = CMTime(seconds: 0.1, preferredTimescale: 600)
  }
  let t = CMTime(seconds: max(0.0, seconds), preferredTimescale: 600)
  if let img = try? gen.copyCGImage(at: t, actualTime: nil) {
    return img
  }
  if exact {
    gen.requestedTimeToleranceBefore = CMTime(seconds: 0.15, preferredTimescale: 600)
    gen.requestedTimeToleranceAfter = CMTime(seconds: 0.15, preferredTimescale: 600)
    return try? gen.copyCGImage(at: t, actualTime: nil)
  }
  return nil
}

func pickBestHighlightFrame(asset: AVURLAsset, maxDurationSec: Double, ciContext: CIContext) -> (CGImage, Double, Double)? {
  let rawDur = CMTimeGetSeconds(asset.duration)
  let effDur = (rawDur.isFinite && rawDur > 0.1) ? min(rawDur, maxDurationSec) : maxDurationSec
  let sampleRatios: [Double] = [0.16, 0.28, 0.40, 0.50, 0.62, 0.74, 0.84]
  var bestImg: CGImage? = nil
  var bestTime: Double = effDur * 0.5
  var bestScore: Double = -1.0

  for ratio in sampleRatios {
    let ts = max(0.05, min(effDur - 0.05, effDur * ratio))
    if let img = extractFrameAt(asset: asset, seconds: ts, exact: true) {
      let sc = scoreFrame(img, timeRatio: ratio, ciContext: ciContext)
      if sc > bestScore {
        bestScore = sc
        bestImg = img
        bestTime = ts
      }
    }
  }
  if let img = bestImg {
    return (img, bestTime, bestScore)
  }
  if let fallback = extractFrameAt(asset: asset, seconds: effDur * 0.5, exact: false) {
    return (fallback, effDur * 0.5, 0.0)
  }
  return nil
}

let args = CommandLine.arguments
let ciContext = CIContext(options: [.useSoftwareRenderer: false])
let fm = FileManager.default

// Mode 3: --extract-frames <inputVideo> <outDir> [count]
if args.count >= 4 && args[1] == "--extract-frames" {
  let vidPath = args[2]
  let outDirPath = args[3]
  let countRaw = args.count >= 5 ? (Int(args[4]) ?? 8) : 8
  let count = max(4, min(12, countRaw))

  guard fm.fileExists(atPath: vidPath) else {
    fail("Input video not found: \(vidPath)")
  }
  let outDirURL = URL(fileURLWithPath: outDirPath)
  try? fm.createDirectory(at: outDirURL, withIntermediateDirectories: true)

  let asset = AVURLAsset(url: URL(fileURLWithPath: vidPath))
  let rawDur = CMTimeGetSeconds(asset.duration)
  let dur = (rawDur.isFinite && rawDur > 0.1) ? rawDur : 3.0

  let startRatio = 0.08
  let endRatio = 0.92
  var framesOut: [[String: Any]] = []
  var bestIdx = 0
  var bestScore = -1.0

  for i in 0..<count {
    let ratio = count == 1 ? 0.5 : (startRatio + (endRatio - startRatio) * Double(i) / Double(count - 1))
    let ts = max(0.04, min(dur - 0.04, dur * ratio))
    guard let img = extractFrameAt(asset: asset, seconds: ts, exact: true) else { continue }
    let sc = scoreFrame(img, timeRatio: ratio, ciContext: ciContext)
    let thumb = downscaleCGImage(img, maxDim: 540.0, ciContext: ciContext)
    let frameName = "frame_\(i).jpg"
    let frameURL = outDirURL.appendingPathComponent(frameName)
    if saveJPEG(thumb, to: frameURL, quality: 0.88) {
      let idx = framesOut.count
      if sc > bestScore {
        bestScore = sc
        bestIdx = idx
      }
      framesOut.append([
        "index": idx,
        "timeSec": (ts * 100.0).rounded() / 100.0,
        "score": sc,
        "isBest": false,
        "path": frameURL.path,
      ])
    }
  }

  if framesOut.isEmpty {
    fail("Failed to extract frames from video: \(vidPath)")
  }
  if bestIdx >= 0 && bestIdx < framesOut.count {
    framesOut[bestIdx]["isBest"] = true
  }

  let res: [String: Any] = [
    "ok": true,
    "durationSec": (dur * 100.0).rounded() / 100.0,
    "bestIndex": bestIdx,
    "frames": framesOut,
  ]
  if let data = try? JSONSerialization.data(withJSONObject: res),
     let json = String(data: data, encoding: .utf8) {
    print(json)
  }
  exit(0)
}

// Mode 4: --extract-cover <inputVideo> <outCoverPath>
if args.count >= 4 && args[1] == "--extract-cover" {
  let vidPath = args[2]
  let outCoverPath = args[3]
  guard fm.fileExists(atPath: vidPath) else {
    fail("Input video not found: \(vidPath)")
  }
  let asset = AVURLAsset(url: URL(fileURLWithPath: vidPath))
  guard let picked = pickBestHighlightFrame(asset: asset, maxDurationSec: 30.0, ciContext: ciContext) else {
    fail("Failed to extract highlight cover from: \(vidPath)")
  }
  let enhanced = enhanceVideoStill(picked.0, ciContext: ciContext)
  let outURL = URL(fileURLWithPath: outCoverPath)
  try? fm.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
  guard saveJPEG(enhanced, to: outURL, quality: 0.96) else {
    fail("Failed to save cover JPEG: \(outCoverPath)")
  }
  let res: [String: Any] = [
    "ok": true,
    "coverPath": outCoverPath,
    "timeSec": (picked.1 * 100.0).rounded() / 100.0,
    "score": picked.2,
  ]
  if let data = try? JSONSerialization.data(withJSONObject: res),
     let json = String(data: data, encoding: .utf8) {
    print(json)
  }
  exit(0)
}

// Mode 5: --stitch <outMp4Path> <outCoverPath> <clip1> [clip2 ...]
if args.count >= 5 && args[1] == "--stitch" {
  let outMp4Path = args[2]
  let outCoverPath = args[3]
  let clipPaths = Array(args[4...]).filter { fm.fileExists(atPath: $0) }
  if clipPaths.isEmpty {
    fail("No valid input video clips found for --stitch")
  }

  let outURL = URL(fileURLWithPath: outMp4Path)
  try? fm.createDirectory(at: outURL.deletingLastPathComponent(), withIntermediateDirectories: true)
  try? fm.removeItem(at: outURL)

  let outW = 1080
  let outH = 1440
  guard let writer = try? AVAssetWriter(outputURL: outURL, fileType: .mp4) else {
    fail("Failed to create AVAssetWriter for stitched video")
  }
  let vSettings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: outW,
    AVVideoHeightKey: outH,
    AVVideoCompressionPropertiesKey: [
      AVVideoAverageBitRateKey: 8_000_000,
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      AVVideoMaxKeyFrameIntervalKey: 30,
    ],
  ]
  let vInput = AVAssetWriterInput(mediaType: .video, outputSettings: vSettings)
  vInput.expectsMediaDataInRealTime = false
  let adaptorAttrs: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: outW,
    kCVPixelBufferHeightKey as String: outH,
  ]
  let pAdaptor = AVAssetWriterInputPixelBufferAdaptor(assetWriterInput: vInput, sourcePixelBufferAttributes: adaptorAttrs)
  writer.add(vInput)
  guard writer.startWriting() else {
    fail("AVAssetWriter failed to start: \(writer.error?.localizedDescription ?? "unknown")")
  }
  writer.startSession(atSourceTime: .zero)
  guard let pPool = pAdaptor.pixelBufferPool else {
    fail("PixelBufferPool unavailable for stitch")
  }

  var cursorTime = CMTime.zero
  var totalWrittenFrames = 0
  var stitchedClips = 0

  for clipPath in clipPaths {
    let srcAsset = AVURLAsset(url: URL(fileURLWithPath: clipPath))
    guard let srcTrack = srcAsset.tracks(withMediaType: .video).first,
          let reader = try? AVAssetReader(asset: srcAsset) else {
      continue
    }
    let trackOut = AVAssetReaderTrackOutput(track: srcTrack, outputSettings: [
      kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    ])
    trackOut.alwaysCopiesSampleData = false
    reader.add(trackOut)
    guard reader.startReading() else { continue }

    let naturalTransform = srcTrack.preferredTransform
    var clipFirstPts: CMTime? = nil
    var clipLastPts: CMTime = .zero
    var clipFrames = 0

    while reader.status == .reading, let sample = trackOut.copyNextSampleBuffer() {
      guard let srcPB = CMSampleBufferGetImageBuffer(sample) else { continue }
      let rawPts = CMSampleBufferGetPresentationTimeStamp(sample)
      if clipFirstPts == nil { clipFirstPts = rawPts }
      let relPts = CMTimeSubtract(rawPts, clipFirstPts!)
      if CMTimeGetSeconds(relPts) < 0 { continue }
      let outPts = CMTimeAdd(cursorTime, relPts)
      clipLastPts = relPts

      while !vInput.isReadyForMoreMediaData {
        Thread.sleep(forTimeInterval: 0.002)
      }
      var dstPB: CVPixelBuffer?
      if CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pPool, &dstPB) == kCVReturnSuccess, let outPB = dstPB {
        var frameCI = CIImage(cvPixelBuffer: srcPB).transformed(by: naturalTransform)
        let ext = frameCI.extent
        if ext.width > 0 && ext.height > 0 {
          let sx = CGFloat(outW) / ext.width
          let sy = CGFloat(outH) / ext.height
          let sc = max(sx, sy)
          let tx = (CGFloat(outW) - ext.width * sc) / 2.0 - ext.origin.x * sc
          let ty = (CGFloat(outH) - ext.height * sc) / 2.0 - ext.origin.y * sc
          frameCI = frameCI.transformed(by: CGAffineTransform(scaleX: sc, y: sc).concatenating(CGAffineTransform(translationX: tx, y: ty)))
            .cropped(to: CGRect(x: 0, y: 0, width: outW, height: outH))
        }
        ciContext.render(frameCI, to: outPB, bounds: CGRect(x: 0, y: 0, width: outW, height: outH), colorSpace: CGColorSpaceCreateDeviceRGB())
        pAdaptor.append(outPB, withPresentationTime: outPts)
        clipFrames += 1
        totalWrittenFrames += 1
      }
    }
    if clipFrames > 0 {
      stitchedClips += 1
      let stepDur = CMTimeAdd(clipLastPts, CMTime(value: 1, timescale: 30))
      cursorTime = CMTimeAdd(cursorTime, stepDur)
    }
  }

  vInput.markAsFinished()
  let finishSem = DispatchSemaphore(value: 0)
  writer.finishWriting { finishSem.signal() }
  finishSem.wait()

  if totalWrittenFrames == 0 || writer.status != .completed {
    fail("Stitch video failed: \(writer.error?.localizedDescription ?? "no frames written")")
  }

  // Extract HD highlight cover from stitched video
  let stitchedAsset = AVURLAsset(url: outURL)
  if let picked = pickBestHighlightFrame(asset: stitchedAsset, maxDurationSec: 60.0, ciContext: ciContext) {
    let enhanced = enhanceVideoStill(picked.0, ciContext: ciContext)
    let coverURL = URL(fileURLWithPath: outCoverPath)
    try? fm.createDirectory(at: coverURL.deletingLastPathComponent(), withIntermediateDirectories: true)
    _ = saveJPEG(enhanced, to: coverURL, quality: 0.96)
  }

  let totalSec = CMTimeGetSeconds(cursorTime)
  let res: [String: Any] = [
    "ok": true,
    "videoPath": outMp4Path,
    "coverPath": outCoverPath,
    "clipCount": stitchedClips,
    "durationSec": (totalSec.isFinite ? (totalSec * 10.0).rounded() / 10.0 : 0.0),
  ]
  if let data = try? JSONSerialization.data(withJSONObject: res),
     let json = String(data: data, encoding: .utf8) {
    print(json)
  }
  exit(0)
}

let isPackageVideoMode = args.count >= 6 && args[1] == "--package-video"
if !isPackageVideoMode && args.count < 4 {
  fail("Usage: local-live-photo.swift <inputImage> <outVideoPath> <outPvtZipPath> [motionPreset] | --package-video <inputImage> <inputVideo> <outVideoPath> <outPvtZipPath> [outCoverImagePath] [--cover-time <sec>] | --extract-frames <inputVideo> <outDir> [count]")
}

let inputPath = isPackageVideoMode ? args[2] : args[1]
let inputVideoPath = isPackageVideoMode ? args[3] : ""
let outVideoPath = isPackageVideoMode ? args[4] : args[2]
let outPvtZipPath = isPackageVideoMode ? args[5] : args[3]

// Parse optional trailing args for --package-video: [outCoverImagePath] [--cover-time <sec>]
var outCoverImagePath = ""
var requestedCoverTimeSec: Double? = nil
if isPackageVideoMode && args.count >= 7 {
  var idx = 6
  if !args[idx].hasPrefix("--") {
    outCoverImagePath = args[idx]
    idx += 1
  }
  while idx < args.count {
    if args[idx] == "--cover-time" && idx + 1 < args.count {
      if let v = Double(args[idx + 1]), v.isFinite && v >= 0.0 {
        requestedCoverTimeSec = v
      }
      idx += 2
    } else {
      idx += 1
    }
  }
}
let motionPreset = (!isPackageVideoMode && args.count >= 5) ? args[4] : "ai_natural"

let durationSec: Double = 3.0
var chosenCoverTimeSec: Double = 1.5
var loadedCGImage: CGImage? = nil

if isPackageVideoMode && (!outCoverImagePath.isEmpty || requestedCoverTimeSec != nil) && fm.fileExists(atPath: inputVideoPath) {
  let vidAsset = AVURLAsset(url: URL(fileURLWithPath: inputVideoPath))
  let rawDur = CMTimeGetSeconds(vidAsset.duration)
  let effDur = (rawDur.isFinite && rawDur > 0.1) ? min(rawDur, durationSec) : durationSec
  if let reqSec = requestedCoverTimeSec {
    let clamped = max(0.0, min(effDur - 0.02, reqSec))
    if let extracted = extractFrameAt(asset: vidAsset, seconds: clamped, exact: true) {
      loadedCGImage = enhanceVideoStill(extracted, ciContext: ciContext)
      chosenCoverTimeSec = clamped
    }
  } else if let best = pickBestHighlightFrame(asset: vidAsset, maxDurationSec: durationSec, ciContext: ciContext) {
    loadedCGImage = enhanceVideoStill(best.0, ciContext: ciContext)
    chosenCoverTimeSec = best.1
  }
}

if loadedCGImage == nil {
  guard fm.fileExists(atPath: inputPath) else {
    fail("Input image not found: \(inputPath)")
  }
  guard let srcData = try? Data(contentsOf: URL(fileURLWithPath: inputPath)),
        let cgSource = CGImageSourceCreateWithData(srcData as CFData, nil),
        let img = CGImageSourceCreateImageAtIndex(cgSource, 0, nil) else {
    fail("Failed to decode image: \(inputPath)")
  }
  loadedCGImage = img
}
guard let baseCGImage = loadedCGImage else {
  fail("Failed to prepare base image")
}

// Preserve native full HD / 3:4 1080x1440 resolution (cap longest edge at 1920 instead of 1080)
let srcW = CGFloat(baseCGImage.width)
let srcH = CGFloat(baseCGImage.height)
let maxDim: CGFloat = 1920.0
let scaleRatio = min(1.0, maxDim / max(srcW, srcH))
let rawW = max(320, Int((srcW * scaleRatio).rounded()))
let rawH = max(320, Int((srcH * scaleRatio).rounded()))
let outW = rawW - (rawW % 2)
let outH = rawH - (rawH % 2)

let assetUUID = UUID().uuidString.uppercased()
let tmpDir = fm.temporaryDirectory.appendingPathComponent("eap_live_\(UUID().uuidString)")
try? fm.createDirectory(at: tmpDir, withIntermediateDirectories: true)
defer { try? fm.removeItem(at: tmpDir) }

let stem = URL(fileURLWithPath: outPvtZipPath).deletingPathExtension().deletingPathExtension().lastPathComponent
let pvtDir = tmpDir.appendingPathComponent("\(stem).pvt")
try? fm.createDirectory(at: pvtDir, withIntermediateDirectories: true)

let jpgURL = pvtDir.appendingPathComponent("IMG.JPG")
let movURL = pvtDir.appendingPathComponent("IMG.MOV")
let plistURL = pvtDir.appendingPathComponent("metadata.plist")

// 1. Write still JPEG with Apple MakerNote AssetIdentifier ("17": assetUUID) at high quality (0.96)
if !saveJPEG(baseCGImage, to: jpgURL, quality: 0.96, makerAppleId: assetUUID) {
  fail("Failed to finalize Live Photo JPEG")
}

// 2. Write <=3.0s H.264 MOV with Apple Live Photo QuickTime metadata
let fps: Int32 = 30
let totalFrames = Int(Double(fps) * durationSec) // 90 frames

guard let writer = try? AVAssetWriter(outputURL: movURL, fileType: .mov) else {
  fail("Failed to initialize AVAssetWriter")
}

let contentIdItem = AVMutableMetadataItem()
contentIdItem.keySpace = .quickTimeMetadata
contentIdItem.key = "com.apple.quicktime.content.identifier" as (NSCopying & NSObjectProtocol)
contentIdItem.value = assetUUID as (NSCopying & NSObjectProtocol)
contentIdItem.dataType = kCMMetadataBaseDataType_UTF8 as String
writer.metadata = [contentIdItem]

let videoSettings: [String: Any] = [
  AVVideoCodecKey: AVVideoCodecType.h264,
  AVVideoWidthKey: outW,
  AVVideoHeightKey: outH,
  AVVideoCompressionPropertiesKey: [
    AVVideoAverageBitRateKey: 8_000_000,
    AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
  ],
]
let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
videoInput.expectsMediaDataInRealTime = false

let pixelAttrs: [String: Any] = [
  kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
  kCVPixelBufferWidthKey as String: outW,
  kCVPixelBufferHeightKey as String: outH,
]
let pixelAdaptor = AVAssetWriterInputPixelBufferAdaptor(
  assetWriterInput: videoInput,
  sourcePixelBufferAttributes: pixelAttrs
)
writer.add(videoInput)

// Timed metadata track for still-image-time (required by iOS Photos to recognize Live Photo)
let metaSpec: [[String: Any]] = [[
  kCMMetadataFormatDescriptionMetadataSpecificationKey_Identifier as String: "mdta/com.apple.quicktime.still-image-time",
  kCMMetadataFormatDescriptionMetadataSpecificationKey_DataType as String: kCMMetadataBaseDataType_SInt8 as String,
]]
var metaDesc: CMFormatDescription?
CMMetadataFormatDescriptionCreateWithMetadataSpecifications(
  allocator: kCFAllocatorDefault,
  metadataType: kCMMetadataFormatType_Boxed,
  metadataSpecifications: metaSpec as CFArray,
  formatDescriptionOut: &metaDesc
)
var metaAdaptor: AVAssetWriterInputMetadataAdaptor?
if let desc = metaDesc {
  let metaInput = AVAssetWriterInput(mediaType: .metadata, outputSettings: nil, sourceFormatHint: desc)
  metaInput.expectsMediaDataInRealTime = false
  writer.add(metaInput)
  metaAdaptor = AVAssetWriterInputMetadataAdaptor(assetWriterInput: metaInput)
}

guard writer.startWriting() else {
  fail("AVAssetWriter failed to start: \(writer.error?.localizedDescription ?? "unknown")")
}
writer.startSession(atSourceTime: .zero)

// Append still-image-time marker matching the exact chosen highlight cover timestamp
if let mAdaptor = metaAdaptor {
  let stillItem = AVMutableMetadataItem()
  stillItem.keySpace = .quickTimeMetadata
  stillItem.key = "com.apple.quicktime.still-image-time" as (NSCopying & NSObjectProtocol)
  stillItem.value = NSNumber(value: Int8(0))
  stillItem.dataType = kCMMetadataBaseDataType_SInt8 as String
  let markerSec = max(0.05, min(durationSec - 0.05, chosenCoverTimeSec))
  let markerRange = CMTimeRange(
    start: CMTime(seconds: markerSec, preferredTimescale: 600),
    duration: CMTime(value: 1, timescale: fps)
  )
  mAdaptor.append(AVTimedMetadataGroup(items: [stillItem], timeRange: markerRange))
}

let baseCI = CIImage(cgImage: baseCGImage)
let baseScaleX = CGFloat(outW) / srcW
let baseScaleY = CGFloat(outH) / srcH
let fitScale = max(baseScaleX, baseScaleY)

guard let pool = pixelAdaptor.pixelBufferPool else {
  fail("PixelBufferPool unavailable")
}

if isPackageVideoMode {
  guard fm.fileExists(atPath: inputVideoPath) else {
    fail("Input AI video not found: \(inputVideoPath)")
  }
  let srcAsset = AVURLAsset(url: URL(fileURLWithPath: inputVideoPath))
  guard let srcTrack = srcAsset.tracks(withMediaType: .video).first,
        let reader = try? AVAssetReader(asset: srcAsset) else {
    fail("Failed to read AI video track: \(inputVideoPath)")
  }
  let readOutSettings: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
  ]
  let trackOutput = AVAssetReaderTrackOutput(track: srcTrack, outputSettings: readOutSettings)
  trackOutput.alwaysCopiesSampleData = false
  reader.add(trackOutput)
  reader.timeRange = CMTimeRange(start: .zero, duration: CMTime(seconds: durationSec, preferredTimescale: 600))
  guard reader.startReading() else {
    fail("AVAssetReader failed to start: \(reader.error?.localizedDescription ?? "unknown")")
  }

  var writtenFrames = 0
  let naturalTransform = srcTrack.preferredTransform
  while reader.status == .reading, let sample = trackOutput.copyNextSampleBuffer() {
    guard let srcPB = CMSampleBufferGetImageBuffer(sample) else { continue }
    let pts = CMSampleBufferGetPresentationTimeStamp(sample)
    if CMTimeGetSeconds(pts) > durationSec { break }
    while !videoInput.isReadyForMoreMediaData {
      Thread.sleep(forTimeInterval: 0.002)
    }
    var dstPB: CVPixelBuffer?
    if CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &dstPB) == kCVReturnSuccess, let outPB = dstPB {
      var frameCI = CIImage(cvPixelBuffer: srcPB).transformed(by: naturalTransform)
      let ext = frameCI.extent
      if ext.width > 0 && ext.height > 0 {
        let sx = CGFloat(outW) / ext.width
        let sy = CGFloat(outH) / ext.height
        let sc = max(sx, sy)
        let tx = (CGFloat(outW) - ext.width * sc) / 2.0 - ext.origin.x * sc
        let ty = (CGFloat(outH) - ext.height * sc) / 2.0 - ext.origin.y * sc
        frameCI = frameCI.transformed(by: CGAffineTransform(scaleX: sc, y: sc).concatenating(CGAffineTransform(translationX: tx, y: ty)))
          .cropped(to: CGRect(x: 0, y: 0, width: outW, height: outH))
      }
      ciContext.render(frameCI, to: outPB, bounds: CGRect(x: 0, y: 0, width: outW, height: outH), colorSpace: CGColorSpaceCreateDeviceRGB())
      pixelAdaptor.append(outPB, withPresentationTime: pts)
      writtenFrames += 1
    }
  }
  if writtenFrames == 0 {
    fail("No video frames decoded from AI video: \(inputVideoPath)")
  }
} else {
  for frameIdx in 0..<totalFrames {
    while !videoInput.isReadyForMoreMediaData {
      Thread.sleep(forTimeInterval: 0.002)
    }
    var pb: CVPixelBuffer?
    let status = CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pb)
    guard status == kCVReturnSuccess, let pixelBuffer = pb else {
      fail("Failed to allocate CVPixelBuffer at frame \(frameIdx)")
    }

    let t = Double(frameIdx) / Double(max(1, totalFrames - 1))
    let ease = 0.5 - 0.5 * cos(t * Double.pi)
    let wave = sin(t * Double.pi)

    var zoom: CGFloat = 1.0
    var panX: CGFloat = 0.0
    var panY: CGFloat = 0.0
    if motionPreset == "zoom_in" {
      zoom = 1.0 + CGFloat(0.055 * ease)
      panY = CGFloat(Double(outH) * 0.008 * wave)
    } else if motionPreset == "drift_right" {
      zoom = 1.045
      panX = CGFloat(Double(outW) * 0.02 * (ease - 0.5))
      panY = CGFloat(Double(outH) * 0.006 * wave)
    } else {
      zoom = 1.015 + CGFloat(0.042 * wave)
      panX = CGFloat(Double(outW) * 0.011 * sin(t * Double.pi * 2.0))
      panY = CGFloat(Double(outH) * 0.007 * (ease - 0.5))
    }

    let finalScale = fitScale * zoom
    let scaledW = srcW * finalScale
    let scaledH = srcH * finalScale
    let tx = (CGFloat(outW) - scaledW) / 2.0 + panX
    let ty = (CGFloat(outH) - scaledH) / 2.0 + panY

    let transform = CGAffineTransform(scaleX: finalScale, y: finalScale).concatenating(CGAffineTransform(translationX: tx, y: ty))
    let frameImg = baseCI.transformed(by: transform).cropped(to: CGRect(x: 0, y: 0, width: outW, height: outH))

    ciContext.render(frameImg, to: pixelBuffer, bounds: CGRect(x: 0, y: 0, width: outW, height: outH), colorSpace: CGColorSpaceCreateDeviceRGB())
    let pts = CMTime(value: CMTimeValue(frameIdx), timescale: fps)
    pixelAdaptor.append(pixelBuffer, withPresentationTime: pts)
  }
}

videoInput.markAsFinished()
metaAdaptor?.assetWriterInput.markAsFinished()

let sem = DispatchSemaphore(value: 0)
writer.finishWriting {
  sem.signal()
}
sem.wait()

if writer.status != .completed {
  fail("AVAssetWriter failed to finish: \(writer.error?.localizedDescription ?? "unknown")")
}

// 3. Write metadata.plist inside .pvt bundle
let plistContent = """
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
\t<key>PFVideoComplementMetadataVersionKey</key>
\t<string>1</string>
</dict>
</plist>
"""
try? plistContent.write(to: plistURL, atomically: true, encoding: .utf8)

// 4. Copy MOV to outVideoPath
let outVidURL = URL(fileURLWithPath: outVideoPath)
try? fm.createDirectory(at: outVidURL.deletingLastPathComponent(), withIntermediateDirectories: true)
try? fm.removeItem(at: outVidURL)
do {
  try fm.copyItem(at: movURL, to: outVidURL)
} catch {
  fail("Failed to write output video: \(error.localizedDescription)")
}

if !outCoverImagePath.isEmpty {
  let outCovURL = URL(fileURLWithPath: outCoverImagePath)
  try? fm.createDirectory(at: outCovURL.deletingLastPathComponent(), withIntermediateDirectories: true)
  try? fm.removeItem(at: outCovURL)
  try? fm.copyItem(at: jpgURL, to: outCovURL)
}

// 5. Zip .pvt bundle into outPvtZipPath
let outZipURL = URL(fileURLWithPath: outPvtZipPath)
try? fm.createDirectory(at: outZipURL.deletingLastPathComponent(), withIntermediateDirectories: true)
try? fm.removeItem(at: outZipURL)

let zipProc = Process()
zipProc.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
zipProc.currentDirectoryURL = tmpDir
zipProc.arguments = ["-r", "-q", outZipURL.path, "\(stem).pvt"]
try? zipProc.run()
zipProc.waitUntilExit()

if zipProc.terminationStatus != 0 || !fm.fileExists(atPath: outZipURL.path) {
  fail("Failed to package .pvt.zip")
}

let result: [String: Any] = [
  "ok": true,
  "assetId": assetUUID,
  "width": outW,
  "height": outH,
  "durationSec": durationSec,
  "coverTimeSec": (chosenCoverTimeSec * 100.0).rounded() / 100.0,
  "motionPreset": motionPreset,
  "videoPath": outVideoPath,
  "pvtZipPath": outPvtZipPath,
]
if let data = try? JSONSerialization.data(withJSONObject: result),
   let json = String(data: data, encoding: .utf8) {
  print(json)
}
