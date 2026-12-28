#!/usr/bin/env swift
// Native macOS PhotoKit CLI for monitoring and exporting Live Photos from a Shared Album (共享相册).
// Usage:
//   photos-shared-album list   --album "产品图"
//   photos-shared-album export --album "产品图" --ids "id1,id2,..." --out-dir "/tmp/out"

import Foundation
import Photos
import ImageIO
import UniformTypeIdentifiers

var outJsonPath = ""

func printJSON(_ obj: Any) {
  let str: String
  if let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
     let s = String(data: data, encoding: .utf8) {
    str = s
  } else {
    str = "{\"ok\":false,\"reason\":\"json_encode_failed\"}"
  }
  if !outJsonPath.isEmpty {
    try? str.write(toFile: outJsonPath, atomically: true, encoding: .utf8)
  }
  print(str)
}

func fail(_ code: String, _ reason: String) -> Never {
  printJSON(["ok": false, "code": code, "reason": reason])
  exit(1)
}

func ensurePhotosAuthorized() {
  var status = PHPhotoLibrary.authorizationStatus(for: .readWrite)
  if status == .notDetermined {
    let sem = DispatchSemaphore(value: 0)
    PHPhotoLibrary.requestAuthorization(for: .readWrite) { newStatus in
      status = newStatus
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + 20)
  }
  if status != .authorized && status != .limited {
    fail("PHOTOS_PERMISSION_DENIED", "未获得照片图库访问权限（status=\(status.rawValue)），请在「系统设置 → 隐私与安全性 → 照片」中允许访问")
  }
}

func findAlbum(named targetName: String) -> (PHAssetCollection, String)? {
  let cleanTarget = targetName.trimmingCharacters(in: .whitespacesAndNewlines)
  // 1. 优先匹配 iCloud 共享相册 (.albumCloudShared)
  let shared = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .albumCloudShared, options: nil)
  var found: (PHAssetCollection, String)? = nil
  shared.enumerateObjects { col, _, stop in
    if (col.localizedTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines) == cleanTarget {
      found = (col, "cloudShared")
      stop.pointee = true
    }
  }
  if let hit = found { return hit }

  // 2. 兼容普通本地相册 (.albumRegular)
  let regular = PHAssetCollection.fetchAssetCollections(with: .album, subtype: .albumRegular, options: nil)
  regular.enumerateObjects { col, _, stop in
    if (col.localizedTitle ?? "").trimmingCharacters(in: .whitespacesAndNewlines) == cleanTarget {
      found = (col, "regular")
      stop.pointee = true
    }
  }
  return found
}

func isoString(_ date: Date?) -> String {
  guard let d = date else { return "" }
  let fmt = ISO8601DateFormatter()
  fmt.formatOptions = [.withInternetDateTime]
  return fmt.string(from: d)
}

func sanitizeStem(_ raw: String, fallback: String) -> String {
  let base = (raw as NSString).deletingPathExtension
  let allowed = CharacterSet.alphanumerics.union(CharacterSet(charactersIn: "_-"))
  let cleaned = base.unicodeScalars.map { allowed.contains($0) ? Character($0) : "_" }
  let s = String(cleaned).trimmingCharacters(in: CharacterSet(charactersIn: "_"))
  return s.isEmpty ? fallback : String(s.prefix(48))
}

func convertToJPEGIfNeeded(srcURL: URL, dstURL: URL) -> Bool {
  let ext = srcURL.pathExtension.lowercased()
  if ext == "jpg" || ext == "jpeg" {
    if srcURL.path != dstURL.path {
      try? FileManager.default.removeItem(at: dstURL)
      return (try? FileManager.default.copyItem(at: srcURL, to: dstURL)) != nil
    }
    return true
  }
  guard let src = CGImageSourceCreateWithURL(srcURL as CFURL, nil),
        let cgImg = CGImageSourceCreateImageAtIndex(src, 0, nil),
        let dest = CGImageDestinationCreateWithURL(dstURL as CFURL, UTType.jpeg.identifier as CFString, 1, nil) else {
    return false
  }
  // 保留原图方向属性（EXIF orientation）
  var props: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: 0.92]
  if let meta = CGImageSourceCopyPropertiesAtIndex(src, 0, nil) as? [CFString: Any],
     let orient = meta[kCGImagePropertyOrientation] {
    props[kCGImagePropertyOrientation] = orient
  }
  CGImageDestinationAddImage(dest, cgImg, props as CFDictionary)
  return CGImageDestinationFinalize(dest)
}

func writeResource(_ resource: PHAssetResource, to url: URL) -> Error? {
  try? FileManager.default.removeItem(at: url)
  let opts = PHAssetResourceRequestOptions()
  opts.isNetworkAccessAllowed = true
  var outErr: Error? = nil
  let sem = DispatchSemaphore(value: 0)
  PHAssetResourceManager.default().writeData(for: resource, toFile: url, options: opts) { err in
    outErr = err
    sem.signal()
  }
  let waitRes = sem.wait(timeout: .now() + 90)
  if waitRes == .timedOut {
    return NSError(domain: "PhotosSharedAlbum", code: 408, userInfo: [NSLocalizedDescriptionKey: "下载 iCloud 实况资源超时"])
  }
  return outErr
}

// Parse CLI arguments
var args = Array(CommandLine.arguments.dropFirst())
var albumName = "产品图"
var idsArg = ""
var outDir = ""

// 先提取 --out-json，确保即便参数错误也能把 JSON 写回文件
var j = 0
while j < args.count {
  if args[j] == "--out-json", j + 1 < args.count {
    outJsonPath = args[j + 1]
    j += 2
  } else {
    j += 1
  }
}

guard let cmd = args.first else {
  fail("MISSING_CMD", "用法: photos-shared-album <list|export> --album <相册名> [--ids <id1,id2>] [--out-dir <目录>] [--out-json <文件>]")
}

var i = 1
while i < args.count {
  let k = args[i]
  if k == "--album", i + 1 < args.count {
    albumName = args[i + 1]
    i += 2
  } else if k == "--ids", i + 1 < args.count {
    idsArg = args[i + 1]
    i += 2
  } else if k == "--out-dir", i + 1 < args.count {
    outDir = args[i + 1]
    i += 2
  } else if k == "--out-json", i + 1 < args.count {
    i += 2
  } else {
    i += 1
  }
}

ensurePhotosAuthorized()

guard let (collection, albumType) = findAlbum(named: albumName) else {
  fail("ALBUM_NOT_FOUND", "未在照片 App 中找到名为「\(albumName)」的共享相册或相册")
}

let fetchOpts = PHFetchOptions()
fetchOpts.sortDescriptors = [NSSortDescriptor(key: "creationDate", ascending: true)]
let assets = PHAsset.fetchAssets(in: collection, options: fetchOpts)

if cmd == "list" {
  var liveItems: [[String: Any]] = []
  assets.enumerateObjects { asset, _, _ in
    let resources = PHAssetResource.assetResources(for: asset)
    let hasPairedVideo = resources.contains { $0.type == .pairedVideo || $0.type == .fullSizePairedVideo }
    let isLive = asset.mediaSubtypes.contains(.photoLive) || hasPairedVideo
    if !isLive { return }
    let photoRes = resources.first { $0.type == .fullSizePhoto } ?? resources.first { $0.type == .photo }
    liveItems.append([
      "id": asset.localIdentifier,
      "filename": photoRes?.originalFilename ?? "live.jpg",
      "createdAt": isoString(asset.creationDate),
      "width": asset.pixelWidth,
      "height": asset.pixelHeight,
    ])
  }
  printJSON([
    "ok": true,
    "album": albumName,
    "albumType": albumType,
    "totalAssets": assets.count,
    "liveCount": liveItems.count,
    "liveAssets": liveItems,
  ])
  exit(0)
}

if cmd == "export" {
  if outDir.isEmpty {
    fail("MISSING_OUT_DIR", "缺少 --out-dir 参数")
  }
  try? FileManager.default.createDirectory(atPath: outDir, withIntermediateDirectories: true)
  let wantedSet = Set(idsArg.split(separator: ",").map { String($0).trimmingCharacters(in: .whitespacesAndNewlines) }.filter { !$0.isEmpty })
  var exported: [[String: Any]] = []
  var errors: [String] = []
  var seq = 0

  assets.enumerateObjects { asset, _, _ in
    if !wantedSet.isEmpty && !wantedSet.contains(asset.localIdentifier) { return }
    let resources = PHAssetResource.assetResources(for: asset)
    let photoRes = resources.first { $0.type == .fullSizePhoto } ?? resources.first { $0.type == .photo }
    let videoRes = resources.first { $0.type == .fullSizePairedVideo } ?? resources.first { $0.type == .pairedVideo }
    guard let pRes = photoRes, let vRes = videoRes else { return }

    seq += 1
    let stem = sanitizeStem(pRes.originalFilename, fallback: String(format: "live_%03d", seq))
    let rawImgExt = (pRes.originalFilename as NSString).pathExtension.lowercased()
    let safeRawExt = rawImgExt.isEmpty ? "heic" : rawImgExt
    let rawImgURL = URL(fileURLWithPath: outDir).appendingPathComponent("\(stem)_raw_\(seq).\(safeRawExt)")
    let jpgImgURL = URL(fileURLWithPath: outDir).appendingPathComponent("\(stem)_\(seq).jpg")
    let movVidURL = URL(fileURLWithPath: outDir).appendingPathComponent("\(stem)_\(seq).mov")

    if let err = writeResource(pRes, to: rawImgURL) {
      errors.append("\(stem) 图片导出失败: \(err.localizedDescription)")
      return
    }
    if !convertToJPEGIfNeeded(srcURL: rawImgURL, dstURL: jpgImgURL) {
      errors.append("\(stem) 图片转 JPEG 失败")
      try? FileManager.default.removeItem(at: rawImgURL)
      return
    }
    if rawImgURL.path != jpgImgURL.path {
      try? FileManager.default.removeItem(at: rawImgURL)
    }

    if let err = writeResource(vRes, to: movVidURL) {
      errors.append("\(stem) 实况视频导出失败: \(err.localizedDescription)")
      try? FileManager.default.removeItem(at: jpgImgURL)
      return
    }

    exported.append([
      "id": asset.localIdentifier,
      "stem": stem,
      "originalFilename": pRes.originalFilename,
      "imagePath": jpgImgURL.path,
      "videoPath": movVidURL.path,
      "createdAt": isoString(asset.creationDate),
    ])
  }

  printJSON([
    "ok": true,
    "album": albumName,
    "exportedCount": exported.count,
    "exported": exported,
    "errors": errors,
  ])
  exit(0)
}

fail("UNKNOWN_CMD", "未知子命令: \(cmd)")
