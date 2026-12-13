#include <jni.h>

#include <algorithm>
#include <cstdint>
#include <cstring>
#include <dlfcn.h>
#include <mutex>
#include <sstream>
#include <string>
#include <vector>

// Viro 3.3 keeps the ARCore session as C++ pointers, not Java Session/Frame
// fields. Offsets are from libviro_renderer.so / libviro_arcore.so in
// @reactvision/react-viro 3.3.0:
//   mNativeRef -> shared_ptr { VROSceneRendererARCore*, control }
//   renderer + 0x140 -> VROARSessionARCore*
//   session  + 0x90  -> arcore::Session*
//   session  + 0xa8  -> arcore::Frame*
//   wrapper  + 0x8   -> ArSession* / ArFrame*

namespace {

struct ArSession;
struct ArFrame;
struct ArImage;
struct ArCamera;
struct ArPose;
struct ArCameraIntrinsics;

using AcquireImage = int (*)(const ArSession*, const ArFrame*, ArImage**);
using ImageSize = void (*)(const ArSession*, const ArImage*, int32_t*);
using ImagePlaneI = void (*)(const ArSession*, const ArImage*, int32_t, int32_t*);
using ImagePlaneData = void (*)(const ArSession*, const ArImage*, int32_t, const uint8_t**, int32_t*);
using ImageRelease = void (*)(ArImage*);
using AcquireCamera = void (*)(const ArSession*, const ArFrame*, ArCamera**);
using CameraRelease = void (*)(ArCamera*);
using CameraIntrinsics = void (*)(const ArSession*, const ArCamera*, ArCameraIntrinsics*);
using CameraPose = void (*)(const ArSession*, const ArCamera*, ArPose*);
using IntrinsicsCreate = void (*)(const ArSession*, ArCameraIntrinsics**);
using IntrinsicsDestroy = void (*)(ArCameraIntrinsics*);
using IntrinsicsFocal = void (*)(const ArSession*, const ArCameraIntrinsics*, float*, float*);
using IntrinsicsDims = void (*)(const ArSession*, const ArCameraIntrinsics*, int32_t*, int32_t*);
using PoseCreate = void (*)(const ArSession*, const float*, ArPose**);
using PoseDestroy = void (*)(ArPose*);
using PoseMatrix = void (*)(const ArSession*, const ArPose*, float*);
using FrameTimestamp = void (*)(const ArSession*, const ArFrame*, int64_t*);
using ConfigCreate = void (*)(const ArSession*, void**);
using ConfigDestroy = void (*)(void*);
using SessionGetConfig = void (*)(const ArSession*, void*);
using ConfigGetDepth = void (*)(const ArSession*, const void*, int*);
using CameraConfigListCreate = void (*)(const ArSession*, void**);
using CameraConfigListDestroy = void (*)(void*);
using CameraConfigListSize = void (*)(const ArSession*, const void*, int32_t*);
using CameraConfigListItem = void (*)(const ArSession*, const void*, int32_t, void*);
using CameraConfigCreate = void (*)(const ArSession*, void**);
using CameraConfigDestroy = void (*)(void*);
using CameraConfigImage = void (*)(const ArSession*, const void*, int32_t*, int32_t*);
using SessionGetCameraConfigs = void (*)(const ArSession*, void*);
using SessionSetCameraConfig = int (*)(ArSession*, const void*);

struct Api {
  AcquireImage rawDepth = nullptr;
  AcquireImage smoothDepth = nullptr;
  AcquireImage confidence = nullptr;
  ImageSize width = nullptr;
  ImageSize height = nullptr;
  ImagePlaneI rowStride = nullptr;
  ImagePlaneI pixelStride = nullptr;
  ImagePlaneData planeData = nullptr;
  ImageRelease release = nullptr;
  AcquireCamera acquireCamera = nullptr;
  CameraRelease releaseCamera = nullptr;
  CameraPose cameraPose = nullptr;
  CameraIntrinsics cameraIntrinsics = nullptr;
  IntrinsicsCreate createIntrinsics = nullptr;
  IntrinsicsDestroy destroyIntrinsics = nullptr;
  IntrinsicsFocal focal = nullptr;
  IntrinsicsFocal principal = nullptr;
  IntrinsicsDims dimensions = nullptr;
  PoseCreate createPose = nullptr;
  PoseDestroy destroyPose = nullptr;
  PoseMatrix poseMatrix = nullptr;
  FrameTimestamp timestamp = nullptr;
  ConfigCreate configCreate = nullptr;
  ConfigDestroy configDestroy = nullptr;
  SessionGetConfig sessionGetConfig = nullptr;
  ConfigGetDepth configGetDepth = nullptr;
  CameraConfigListCreate listCreate = nullptr;
  CameraConfigListDestroy listDestroy = nullptr;
  CameraConfigListSize listSize = nullptr;
  CameraConfigListItem listItem = nullptr;
  CameraConfigCreate cameraConfigCreate = nullptr;
  CameraConfigDestroy cameraConfigDestroy = nullptr;
  CameraConfigImage cameraConfigImage = nullptr;
  SessionGetCameraConfigs getCameraConfigs = nullptr;
  SessionSetCameraConfig setCameraConfig = nullptr;
  AcquireImage cameraImage = nullptr;
  bool ready = false;
};

Api& api() {
  static Api loaded = [] {
    Api out;
    void* lib = dlopen("libarcore_sdk_c.so", RTLD_NOW | RTLD_NOLOAD);
    if (!lib) lib = dlopen("libarcore_sdk_c.so", RTLD_NOW);
    if (!lib) return out;
    auto load = [lib](const char* name) { return dlsym(lib, name); };
    out.rawDepth = reinterpret_cast<AcquireImage>(load("ArFrame_acquireRawDepthImage16Bits"));
    out.smoothDepth = reinterpret_cast<AcquireImage>(load("ArFrame_acquireDepthImage16Bits"));
    out.confidence = reinterpret_cast<AcquireImage>(load("ArFrame_acquireRawDepthConfidenceImage"));
    out.width = reinterpret_cast<ImageSize>(load("ArImage_getWidth"));
    out.height = reinterpret_cast<ImageSize>(load("ArImage_getHeight"));
    out.rowStride = reinterpret_cast<ImagePlaneI>(load("ArImage_getPlaneRowStride"));
    out.pixelStride = reinterpret_cast<ImagePlaneI>(load("ArImage_getPlanePixelStride"));
    out.planeData = reinterpret_cast<ImagePlaneData>(load("ArImage_getPlaneData"));
    out.release = reinterpret_cast<ImageRelease>(load("ArImage_release"));
    out.acquireCamera = reinterpret_cast<AcquireCamera>(load("ArFrame_acquireCamera"));
    out.releaseCamera = reinterpret_cast<CameraRelease>(load("ArCamera_release"));
    out.cameraPose = reinterpret_cast<CameraPose>(load("ArCamera_getPose"));
    out.cameraIntrinsics = reinterpret_cast<CameraIntrinsics>(load("ArCamera_getImageIntrinsics"));
    out.createIntrinsics = reinterpret_cast<IntrinsicsCreate>(load("ArCameraIntrinsics_create"));
    out.destroyIntrinsics = reinterpret_cast<IntrinsicsDestroy>(load("ArCameraIntrinsics_destroy"));
    out.focal = reinterpret_cast<IntrinsicsFocal>(load("ArCameraIntrinsics_getFocalLength"));
    out.principal = reinterpret_cast<IntrinsicsFocal>(load("ArCameraIntrinsics_getPrincipalPoint"));
    out.dimensions = reinterpret_cast<IntrinsicsDims>(load("ArCameraIntrinsics_getImageDimensions"));
    out.createPose = reinterpret_cast<PoseCreate>(load("ArPose_create"));
    out.destroyPose = reinterpret_cast<PoseDestroy>(load("ArPose_destroy"));
    out.poseMatrix = reinterpret_cast<PoseMatrix>(load("ArPose_getMatrix"));
    out.timestamp = reinterpret_cast<FrameTimestamp>(load("ArFrame_getTimestamp"));
    out.configCreate = reinterpret_cast<ConfigCreate>(load("ArConfig_create"));
    out.configDestroy = reinterpret_cast<ConfigDestroy>(load("ArConfig_destroy"));
    out.sessionGetConfig = reinterpret_cast<SessionGetConfig>(load("ArSession_getConfig"));
    out.configGetDepth = reinterpret_cast<ConfigGetDepth>(load("ArConfig_getDepthMode"));
    out.cameraImage = reinterpret_cast<AcquireImage>(load("ArFrame_acquireCameraImage"));
    out.listCreate = reinterpret_cast<CameraConfigListCreate>(load("ArCameraConfigList_create"));
    out.listDestroy = reinterpret_cast<CameraConfigListDestroy>(load("ArCameraConfigList_destroy"));
    out.listSize = reinterpret_cast<CameraConfigListSize>(load("ArCameraConfigList_getSize"));
    out.listItem = reinterpret_cast<CameraConfigListItem>(load("ArCameraConfigList_getItem"));
    out.cameraConfigCreate = reinterpret_cast<CameraConfigCreate>(load("ArCameraConfig_create"));
    out.cameraConfigDestroy = reinterpret_cast<CameraConfigDestroy>(load("ArCameraConfig_destroy"));
    out.cameraConfigImage = reinterpret_cast<CameraConfigImage>(load("ArCameraConfig_getImageDimensions"));
    out.getCameraConfigs = reinterpret_cast<SessionGetCameraConfigs>(load("ArSession_getSupportedCameraConfigs"));
    out.setCameraConfig = reinterpret_cast<SessionSetCameraConfig>(load("ArSession_setCameraConfig"));
    out.ready = out.smoothDepth && out.width && out.height && out.rowStride && out.pixelStride && out.planeData &&
                out.release && out.acquireCamera && out.releaseCamera && out.cameraPose && out.cameraIntrinsics &&
                out.createIntrinsics && out.destroyIntrinsics && out.focal && out.principal && out.dimensions &&
                out.createPose && out.destroyPose && out.poseMatrix;
    return out;
  }();
  return loaded;
}

template <typename T>
T readAt(const void* base, size_t offset) {
  T value{};
  std::memcpy(&value, static_cast<const char*>(base) + offset, sizeof(T));
  return value;
}

bool plausible(const void* pointer) {
  const auto value = reinterpret_cast<uintptr_t>(pointer);
  return value > 0x10000 && (value % sizeof(void*)) == 0;
}

std::mutex gate;
std::string detail;
std::vector<uint8_t> jpegBytes;
float colorMeta[22] = {};
int64_t lastTimestamp = 0;
ArSession* configuredSession = nullptr;
int configuredWidth = 0;
int configuredHeight = 0;
int sessionOffset = -1;
int rendererKind = -1;

bool libraryHas(void* pointer, const char* library) {
  if (!plausible(pointer)) return false;
  Dl_info info{};
  if (dladdr(pointer, &info) == 0 || info.dli_fname == nullptr) return false;
  return std::strstr(info.dli_fname, library) != nullptr;
}

bool vtableIn(void* object, const char* library) {
  if (!plausible(object)) return false;
  return libraryHas(readAt<void*>(object, 0), library);
}

struct Found {
  ArSession* session = nullptr;
  ArFrame* frame = nullptr;
  void* sessionObject = nullptr;
  int offset = -1;
  int kind = -1;
};

bool pairFrom(void* sessionObject, Found& found) {
  if (!vtableIn(sessionObject, "libviro_renderer.so")) return false;
  void* sessionWrap = readAt<void*>(sessionObject, 0x90);
  void* frameWrap = readAt<void*>(sessionObject, 0xa8);
  if (!vtableIn(sessionWrap, "libviro_arcore.so") || !vtableIn(frameWrap, "libviro_arcore.so")) return false;
  auto* session = readAt<ArSession*>(sessionWrap, 8);
  auto* frame = readAt<ArFrame*>(frameWrap, 8);
  if (!plausible(session) || !plausible(frame)) return false;
  found.session = session;
  found.frame = frame;
  found.sessionObject = sessionObject;
  return true;
}

Found findSession(jlong nativeRef, std::string& why) {
  Found found;
  // Android tags the top byte of heap pointers (Scudo / MTE). As a signed
  // jlong those addresses are negative, so a signed compare treats a live
  // renderer pointer as empty and never reads the session.
  if (static_cast<uint64_t>(nativeRef) < 0x10000ull) {
    why = "no session: Viro renderer pointer is empty";
    return found;
  }
  void* box = reinterpret_cast<void*>(static_cast<uintptr_t>(nativeRef));
  void* fromShared = plausible(box) ? readAt<void*>(box, 0) : nullptr;
  void* renderer = nullptr;
  int kind = -1;
  if (vtableIn(fromShared, "libviro_renderer.so")) {
    renderer = fromShared;
    kind = 0;
  } else if (vtableIn(box, "libviro_renderer.so")) {
    renderer = box;
    kind = 1;
  }
  if (!renderer) {
    why = "no session: the renderer pointer does not point at Viro's ARCore renderer";
    return found;
  }
  auto consider = [&](int offset) -> bool {
    void* sessionObject = readAt<void*>(renderer, static_cast<size_t>(offset));
    if (!pairFrom(sessionObject, found)) return false;
    found.offset = offset;
    found.kind = kind;
    sessionOffset = offset;
    rendererKind = kind;
    return true;
  };
  if (rendererKind == kind && sessionOffset >= 0 && consider(sessionOffset)) return found;
  if (consider(0x140)) return found;
  void* slot = readAt<void*>(renderer, 0x140);
  std::ostringstream text;
  text << "renderer=" << std::hex << reinterpret_cast<uintptr_t>(renderer)
       << " sessionObj=" << reinterpret_cast<uintptr_t>(slot) << ". ";
  if (!plausible(slot)) text << "session object is null. ";
  else if (!vtableIn(slot, "libviro_renderer.so")) text << "session slot is not a Viro object. ";
  else {
    void* frameWrap = readAt<void*>(slot, 0xa8);
    text << "arFrameWrap=" << reinterpret_cast<uintptr_t>(frameWrap) << ". ";
    if (!plausible(frameWrap)) text << "frame pointer is null (session.update has not stored a frame). ";
    else text << "frame object does not look like ARCore's current frame. ";
  }
  why = "no session: " + text.str();
  if (why.empty()) why = "no session: Viro's AR session object was not reachable";
  else why = "no session: " + why;
  return found;
}

const char* depthModeName(int mode) {
  switch (mode) {
    case 0: return "disabled";
    case 1: return "automatic";
    case 2: return "raw-only";
    default: return "unknown";
  }
}

std::string chooseLargestCpuImage(const Api& symbols, ArSession* session) {
  if (configuredSession == session && configuredWidth > 0) {
    return " cpu=" + std::to_string(configuredWidth) + "x" + std::to_string(configuredHeight);
  }
  configuredSession = session;
  if (!symbols.listCreate || !symbols.listDestroy || !symbols.listSize || !symbols.listItem || !symbols.cameraConfigCreate ||
      !symbols.cameraConfigDestroy || !symbols.cameraConfigImage || !symbols.getCameraConfigs || !symbols.setCameraConfig) {
    return " cpu=session-default";
  }
  void* list = nullptr;
  symbols.listCreate(session, &list);
  if (!list) return " cpu=session-default";
  symbols.getCameraConfigs(session, list);
  int32_t size = 0;
  symbols.listSize(session, list, &size);
  void* config = nullptr;
  symbols.cameraConfigCreate(session, &config);
  int bestArea = 0;
  int bestIndex = -1;
  int bestW = 0;
  int bestH = 0;
  if (config) {
    for (int32_t index = 0; index < size; index++) {
      symbols.listItem(session, list, index, config);
      int32_t width = 0;
      int32_t height = 0;
      symbols.cameraConfigImage(session, config, &width, &height);
      const int area = width * height;
      if (area > bestArea) {
        bestArea = area;
        bestIndex = index;
        bestW = width;
        bestH = height;
      }
    }
    if (bestIndex >= 0) {
      symbols.listItem(session, list, bestIndex, config);
      const int status = symbols.setCameraConfig(session, config);
      if (status == 0) {
        configuredWidth = bestW;
        configuredHeight = bestH;
      }
    }
    symbols.cameraConfigDestroy(config);
  }
  symbols.listDestroy(list);
  if (configuredWidth > 0) return " cpu=" + std::to_string(configuredWidth) + "x" + std::to_string(configuredHeight);
  return " cpu=session-default";
}

int readDepthMode(const Api& symbols, ArSession* session) {
  if (!symbols.configCreate || !symbols.sessionGetConfig || !symbols.configGetDepth || !symbols.configDestroy) return -1;
  void* config = nullptr;
  symbols.configCreate(session, &config);
  if (!config) return -1;
  symbols.sessionGetConfig(session, config);
  int mode = -1;
  symbols.configGetDepth(session, config, &mode);
  symbols.configDestroy(config);
  return mode;
}

void transform(const float* matrix, float x, float y, float z, float& ox, float& oy, float& oz) {
  ox = matrix[0] * x + matrix[4] * y + matrix[8] * z + matrix[12];
  oy = matrix[1] * x + matrix[5] * y + matrix[9] * z + matrix[13];
  oz = matrix[2] * x + matrix[6] * y + matrix[10] * z + matrix[14];
}

std::vector<float> unproject(const Api& symbols, ArSession* session, ArImage* image, ArImage* confidence, const float* matrix, float fx, float fy, float cx, float cy, int32_t intrinsicWidth, int32_t intrinsicHeight) {
  int32_t width = 0;
  int32_t height = 0;
  int32_t rowStride = 0;
  int32_t pixelStride = 0;
  const uint8_t* data = nullptr;
  int32_t dataSize = 0;
  symbols.width(session, image, &width);
  symbols.height(session, image, &height);
  symbols.rowStride(session, image, 0, &rowStride);
  symbols.pixelStride(session, image, 0, &pixelStride);
  symbols.planeData(session, image, 0, &data, &dataSize);
  const uint8_t* confidenceData = nullptr;
  int32_t confidenceStride = 0;
  int32_t confidenceSize = 0;
  if (confidence) {
    symbols.rowStride(session, confidence, 0, &confidenceStride);
    symbols.planeData(session, confidence, 0, &confidenceData, &confidenceSize);
  }
  std::vector<float> points;
  if (!data || width < 8 || height < 8 || pixelStride < 2 || fx < 1.f || fy < 1.f) return points;
  const float scaleX = static_cast<float>(width) / std::max(intrinsicWidth, 1);
  const float scaleY = static_cast<float>(height) / std::max(intrinsicHeight, 1);
  fx *= scaleX;
  fy *= scaleY;
  cx *= scaleX;
  cy *= scaleY;
  const int step = std::max(4, std::max(width, height) / 14);
  points.reserve(160 * 3);
  for (int y = step; y < height - step && points.size() < 160 * 3; y += step) {
    for (int x = step; x < width - step && points.size() < 160 * 3; x += step) {
      const int index = y * rowStride + x * pixelStride;
      if (index < 0 || index + 1 >= dataSize) continue;
      if (confidenceData) {
        const int confidenceIndex = y * confidenceStride + x;
        if (confidenceIndex < 0 || confidenceIndex >= confidenceSize || confidenceData[confidenceIndex] < 96) continue;
      }
      const int millimeters = data[index] | (data[index + 1] << 8);
      if (millimeters < 150 || millimeters > 6000) continue;
      const float meters = millimeters / 1000.f;
      const float cameraX = (x - cx) * meters / fx;
      const float cameraY = -(y - cy) * meters / fy;
      float worldX = 0;
      float worldY = 0;
      float worldZ = 0;
      transform(matrix, cameraX, cameraY, -meters, worldX, worldY, worldZ);
      points.push_back(worldX);
      points.push_back(worldY);
      points.push_back(worldZ);
    }
  }
  return points;
}

struct Shot {
  int status = -101;
  int source = 0;
  std::vector<float> points;
};

Shot readImage(const Api& symbols, ArSession* session, ArFrame* frame, AcquireImage acquire, int source, const float* matrix, float fx, float fy, float cx, float cy, int32_t intrinsicWidth, int32_t intrinsicHeight, bool withConfidence) {
  Shot shot;
  ArImage* image = nullptr;
  ArImage* confidence = nullptr;
  const int status = acquire(session, frame, &image);
  if (status != 0 || !image) {
    if (image) symbols.release(image);
    shot.status = status == 0 ? -12 : status;
    return shot;
  }
  if (withConfidence && symbols.confidence) {
    if (symbols.confidence(session, frame, &confidence) != 0) {
      if (confidence) symbols.release(confidence);
      confidence = nullptr;
    }
  }
  shot.points = unproject(symbols, session, image, confidence, matrix, fx, fy, cx, cy, intrinsicWidth, intrinsicHeight);
  if (confidence) symbols.release(confidence);
  symbols.release(image);
  shot.source = source;
  shot.status = shot.points.empty() ? -102 : 0;
  return shot;
}

bool jpegFromFrame(JNIEnv* env, const Api& symbols, ArSession* session, ArFrame* frame, float fx, float fy, float cx, float cy, const float* matrix) {
  jpegBytes.clear();
  std::memset(colorMeta, 0, sizeof(colorMeta));
  if (!symbols.cameraImage) return false;
  ArImage* image = nullptr;
  const int status = symbols.cameraImage(session, frame, &image);
  if (status != 0 || !image) {
    if (image) symbols.release(image);
    detail += status == -12 ? " Color image is not ready yet." : " Color image status " + std::to_string(status) + ".";
    return false;
  }
  int32_t width = 0;
  int32_t height = 0;
  symbols.width(session, image, &width);
  symbols.height(session, image, &height);
  const int step = std::max(1, std::max(width, height) / 3600);
  const int outW = std::max(1, width / step);
  const int outH = std::max(1, height / step);
  std::vector<int32_t> pixels(static_cast<size_t>(outW * outH));
  auto plane = [&](int index, const uint8_t*& data, int32_t& rowStride, int32_t& pixelStride, int32_t& size) {
    data = nullptr;
    rowStride = 0;
    pixelStride = 0;
    size = 0;
    symbols.rowStride(session, image, index, &rowStride);
    symbols.pixelStride(session, image, index, &pixelStride);
    symbols.planeData(session, image, index, &data, &size);
  };
  const uint8_t* yData = nullptr;
  const uint8_t* uData = nullptr;
  const uint8_t* vData = nullptr;
  int32_t yRow = 0, yPix = 0, ySize = 0, uRow = 0, uPix = 0, uSize = 0, vRow = 0, vPix = 0, vSize = 0;
  plane(0, yData, yRow, yPix, ySize);
  plane(1, uData, uRow, uPix, uSize);
  plane(2, vData, vRow, vPix, vSize);
  if (yData) {
    for (int y = 0; y < outH; y++) {
      for (int x = 0; x < outW; x++) {
        const int sx = x * step;
        const int sy = y * step;
        const int yIndex = sy * yRow + sx * std::max(yPix, 1);
        const int luma = yIndex >= 0 && yIndex < ySize ? yData[yIndex] : 0;
        const int cxel = sx / 2;
        const int cyel = sy / 2;
        const int uIndex = cyel * uRow + cxel * std::max(uPix, 1);
        const int vIndex = cyel * vRow + cxel * std::max(vPix, 1);
        const int chromaU = uData && uIndex >= 0 && uIndex < uSize ? uData[uIndex] : 128;
        const int chromaV = vData && vIndex >= 0 && vIndex < vSize ? vData[vIndex] : 128;
        const int r = std::clamp(static_cast<int>(luma + 1.402f * (chromaV - 128)), 0, 255);
        const int g = std::clamp(static_cast<int>(luma - 0.344136f * (chromaU - 128) - 0.714136f * (chromaV - 128)), 0, 255);
        const int b = std::clamp(static_cast<int>(luma + 1.772f * (chromaU - 128)), 0, 255);
        pixels[static_cast<size_t>(y * outW + x)] = (0xFF << 24) | (r << 16) | (g << 8) | b;
      }
    }
  }
  symbols.release(image);
  if (!yData) return false;
  jclass bitmapClass = env->FindClass("android/graphics/Bitmap");
  jclass configClass = env->FindClass("android/graphics/Bitmap$Config");
  jclass formatClass = env->FindClass("android/graphics/Bitmap$CompressFormat");
  jclass streamClass = env->FindClass("java/io/ByteArrayOutputStream");
  if (!bitmapClass || !configClass || !formatClass || !streamClass) return false;
  jobject config = env->GetStaticObjectField(configClass, env->GetStaticFieldID(configClass, "ARGB_8888", "Landroid/graphics/Bitmap$Config;"));
  jintArray colors = env->NewIntArray(outW * outH);
  env->SetIntArrayRegion(colors, 0, outW * outH, pixels.data());
  jobject bitmap = env->CallStaticObjectMethod(
    bitmapClass,
    env->GetStaticMethodID(bitmapClass, "createBitmap", "([IIILandroid/graphics/Bitmap$Config;)Landroid/graphics/Bitmap;"),
    colors, outW, outH, config);
  jobject stream = env->NewObject(streamClass, env->GetMethodID(streamClass, "<init>", "()V"));
  jobject format = env->GetStaticObjectField(formatClass, env->GetStaticFieldID(formatClass, "JPEG", "Landroid/graphics/Bitmap$CompressFormat;"));
  env->CallBooleanMethod(bitmap, env->GetMethodID(bitmapClass, "compress", "(Landroid/graphics/Bitmap$CompressFormat;ILjava/io/OutputStream;)Z"), format, 90, stream);
  jbyteArray bytes = static_cast<jbyteArray>(env->CallObjectMethod(stream, env->GetMethodID(streamClass, "toByteArray", "()[B")));
  if (!bytes) return false;
  const jsize length = env->GetArrayLength(bytes);
  jpegBytes.resize(static_cast<size_t>(length));
  env->GetByteArrayRegion(bytes, 0, length, reinterpret_cast<jbyte*>(jpegBytes.data()));
  const float scale = 1.f / static_cast<float>(step);
  colorMeta[0] = static_cast<float>(outW);
  colorMeta[1] = static_cast<float>(outH);
  colorMeta[2] = fx * scale;
  colorMeta[3] = fy * scale;
  colorMeta[4] = cx * scale;
  colorMeta[5] = cy * scale;
  for (int i = 0; i < 16; i++) colorMeta[6 + i] = matrix[i];
  return !jpegBytes.empty();
}

jfloatArray pack(JNIEnv* env, int status, int source, const std::vector<float>& points) {
  const jsize count = static_cast<jsize>(3 + points.size());
  std::vector<float> out(static_cast<size_t>(count));
  out[0] = static_cast<float>(status);
  out[1] = static_cast<float>(source);
  out[2] = static_cast<float>(points.size() / 3);
  if (!points.empty()) std::memcpy(out.data() + 3, points.data(), points.size() * sizeof(float));
  jfloatArray array = env->NewFloatArray(count);
  env->SetFloatArrayRegion(array, 0, count, out.data());
  return array;
}

}  // namespace

extern "C" JNIEXPORT jfloatArray JNICALL
Java_expo_modules_rockvision_DepthNative_read(JNIEnv* env, jclass, jlong nativeRef, jint wantColor) {
  std::lock_guard<std::mutex> lock(gate);
  detail.clear();
  jpegBytes.clear();
  const Api& symbols = api();
  if (!symbols.ready) {
    detail = "ARCore depth symbols are not loaded";
    return pack(env, -103, 0, {});
  }
  std::string why;
  const Found found = findSession(nativeRef, why);
  if (!found.session || !found.frame) {
    detail = why;
    return pack(env, -100, 0, {});
  }
  int64_t timestamp = 0;
  if (symbols.timestamp) symbols.timestamp(found.session, found.frame, &timestamp);
  const int mode = readDepthMode(symbols, found.session);
  std::ostringstream note;
  note << "frame ts=" << timestamp << " depthMode=" << depthModeName(mode) << chooseLargestCpuImage(symbols, found.session);
  if (found.offset != 0x140) note << " sessionOffset=" << found.offset;
  if (timestamp == 0) {
    detail = "null frame timestamp: Viro has a frame object but session.update has not filled it yet. " + note.str();
    return pack(env, -101, 0, {});
  }
  if (lastTimestamp != 0 && timestamp == lastTimestamp) {
    note << " same timestamp as the previous read";
  }
  lastTimestamp = timestamp;
  if (mode == 0) {
    detail = "DepthMode is disabled on Viro's session, so acquireDepthImage cannot run. " + note.str();
    return pack(env, -107, 0, {});
  }

  ArCamera* camera = nullptr;
  symbols.acquireCamera(found.session, found.frame, &camera);
  if (!camera) {
    detail = "null frame camera: acquireCamera returned nothing. " + note.str();
    return pack(env, -101, 0, {});
  }
  ArPose* pose = nullptr;
  ArCameraIntrinsics* intrinsics = nullptr;
  symbols.createPose(found.session, nullptr, &pose);
  symbols.createIntrinsics(found.session, &intrinsics);
  symbols.cameraPose(found.session, camera, pose);
  symbols.cameraIntrinsics(found.session, camera, intrinsics);
  float matrix[16] = {};
  float fx = 0;
  float fy = 0;
  float cx = 0;
  float cy = 0;
  int32_t imageWidth = 1;
  int32_t imageHeight = 1;
  symbols.poseMatrix(found.session, pose, matrix);
  symbols.focal(found.session, intrinsics, &fx, &fy);
  symbols.principal(found.session, intrinsics, &cx, &cy);
  symbols.dimensions(found.session, intrinsics, &imageWidth, &imageHeight);
  symbols.destroyPose(pose);
  symbols.destroyIntrinsics(intrinsics);
  symbols.releaseCamera(camera);
  if (wantColor) jpegFromFrame(env, symbols, found.session, found.frame, fx, fy, cx, cy, matrix);
  if (fx < 1.f || fy < 1.f) {
    detail = "The camera intrinsics are not ready. " + note.str();
    return pack(env, -104, 0, {});
  }
  if (wantColor) {
    detail = jpegBytes.empty() ? "Color image was not acquired. " + note.str() : "Color and depth share this frame. " + note.str();
    if (!jpegBytes.empty()) return pack(env, 0, 3, {});
  }

  if (symbols.rawDepth) {
    Shot raw = readImage(symbols, found.session, found.frame, symbols.rawDepth, 1, matrix, fx, fy, cx, cy, imageWidth, imageHeight, true);
    if (raw.status == 0) {
      detail = "Depth image is on (raw). " + note.str();
      return pack(env, 0, raw.source, raw.points);
    }
    if (raw.status == -11) {
      detail = "ResourceExhaustedException: too many ARCore images are still open. " + note.str();
      return pack(env, raw.status, 0, {});
    }
    note << " raw=" << raw.status;
  }
  Shot smooth = readImage(symbols, found.session, found.frame, symbols.smoothDepth, 2, matrix, fx, fy, cx, cy, imageWidth, imageHeight, false);
  if (smooth.status == 0) {
    detail = "Depth image is on (smooth). " + note.str();
    return pack(env, 0, smooth.source, smooth.points);
  }
  if (smooth.status == -12) detail = "NotYetAvailableException: depth image is not ready for this frame. " + note.str();
  else if (smooth.status == -11) detail = "ResourceExhaustedException: too many ARCore images are still open. " + note.str();
  else if (smooth.status == -102) detail = "NotYetAvailableException: this depth image had no points in range. " + note.str();
  else detail = "ArStatus " + std::to_string(smooth.status) + ". " + note.str();
  return pack(env, smooth.status, 0, {});
}

extern "C" JNIEXPORT jstring JNICALL
Java_expo_modules_rockvision_DepthNative_detail(JNIEnv* env, jclass) {
  std::lock_guard<std::mutex> lock(gate);
  return env->NewStringUTF(detail.c_str());
}

extern "C" JNIEXPORT jbyteArray JNICALL
Java_expo_modules_rockvision_DepthNative_jpeg(JNIEnv* env, jclass) {
  std::lock_guard<std::mutex> lock(gate);
  if (jpegBytes.empty()) return env->NewByteArray(0);
  jbyteArray bytes = env->NewByteArray(static_cast<jsize>(jpegBytes.size()));
  env->SetByteArrayRegion(bytes, 0, static_cast<jsize>(jpegBytes.size()), reinterpret_cast<const jbyte*>(jpegBytes.data()));
  return bytes;
}

extern "C" JNIEXPORT jfloatArray JNICALL
Java_expo_modules_rockvision_DepthNative_colorMeta(JNIEnv* env, jclass) {
  std::lock_guard<std::mutex> lock(gate);
  jfloatArray array = env->NewFloatArray(22);
  env->SetFloatArrayRegion(array, 0, 22, colorMeta);
  return array;
}
