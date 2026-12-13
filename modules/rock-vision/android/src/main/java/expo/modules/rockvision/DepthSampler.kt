package expo.modules.rockvision

import android.app.Activity
import android.graphics.Bitmap
import android.media.ExifInterface
import android.opengl.GLSurfaceView
import android.util.Base64
import android.view.Surface
import android.view.View
import android.view.ViewGroup
import java.io.ByteArrayOutputStream
import java.io.File
import java.lang.reflect.InvocationTargetException
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/** Sensor frames are landscape. The tag tells ODM which way is up without moving the pixels the intrinsics describe. */
private fun stampOrientation(jpegBase64: String, activity: Activity): String {
  val rotation = activity.display?.rotation ?: Surface.ROTATION_0
  val orientation = when (rotation) {
    Surface.ROTATION_90 -> ExifInterface.ORIENTATION_NORMAL
    Surface.ROTATION_180 -> ExifInterface.ORIENTATION_ROTATE_270
    Surface.ROTATION_270 -> ExifInterface.ORIENTATION_ROTATE_180
    else -> ExifInterface.ORIENTATION_ROTATE_90
  }
  val file = File.createTempFile("mc-frame", ".jpg", activity.cacheDir)
  return try {
    file.writeBytes(Base64.decode(jpegBase64, Base64.DEFAULT))
    val exif = ExifInterface(file.absolutePath)
    exif.setAttribute(ExifInterface.TAG_ORIENTATION, orientation.toString())
    exif.saveAttributes()
    Base64.encodeToString(file.readBytes(), Base64.NO_WRAP)
  } catch (_: Exception) {
    jpegBase64
  } finally {
    file.delete()
  }
}

object DepthSampler {
  private val gate = Any()
  private val depthBusy = AtomicBoolean(false)
  private val listenerInstalled = AtomicBoolean(false)
  @Volatile private var latestPacked: FloatArray? = null
  @Volatile private var latestAt = 0L

  fun captureColor(activity: Activity): Map<String, Any> {
    val native = readOnCameraThread(activity, wantColor = true)
    val frame = if (native != null && native["jpegBase64"] is String) native else readFrame(activity, wantColor = true)
    val jpeg = frame["jpegBase64"] as? String ?: return frame
    val width = (frame["width"] as? Number)?.toInt() ?: return frame
    val height = (frame["height"] as? Number)?.toInt() ?: return frame
    if (width < height) return frame
    return frame + mapOf("jpegBase64" to stampOrientation(jpeg, activity))
  }

  fun sample(activity: Activity): Map<String, Any> {
    val native = readOnCameraThread(activity, wantColor = false)
    if (native != null) return native
    return readFrame(activity, wantColor = false)
  }

  /**
   * Viro stores the ARCore session as a native pointer, so the Java Frame walk
   * never sees a frame. Read the frame Viro just updated, on the GL thread.
   */
  private fun readOnCameraThread(activity: Activity, wantColor: Boolean): Map<String, Any>? {
    val ar = findArView(activity) ?: return null
    val ref = rendererRef(ar)
    if (ref == 0L) return skipped("no session: Viro's renderer pointer is missing")
    val surface = ar.javaClass.methods.firstOrNull { it.name == "getSurfaceView" && it.parameterCount == 0 }?.invoke(ar) as? GLSurfaceView
      ?: return skipped("The camera surface is not ready.")
    installFrameListener(ar, surface)
    if (!wantColor && System.nanoTime() - latestAt < 250_000_000L && latestPacked != null) {
      return pointsFrom(latestPacked)
    }
    if (!depthBusy.compareAndSet(false, true)) {
      return skipped("NotYetAvailableException: a depth read is already running")
    }
    val latch = CountDownLatch(1)
    var packed: FloatArray? = null
    var failure: String? = null
    try {
      surface.queueEvent {
        try {
          packed = DepthNative.read(ref, if (wantColor) 1 else 0)
          if (!wantColor && packed != null && packed.size >= 3 && packed[0].toInt() == 0) {
            latestPacked = packed
            latestAt = System.nanoTime()
          }
        } catch (error: Throwable) {
          failure = "${error.javaClass.simpleName}: ${error.message ?: "depth read failed"}"
        } finally {
          depthBusy.set(false)
          latch.countDown()
        }
      }
    } catch (error: Exception) {
      depthBusy.set(false)
      return skipped("${error.javaClass.simpleName}: ${error.message ?: "could not schedule the depth read"}")
    }
    if (!latch.await(180, TimeUnit.MILLISECONDS)) {
      return skipped("NotYetAvailableException: the camera thread did not finish the depth read")
    }
    val error = failure
    if (error != null) return skipped(error)
    return pointsFrom(packed, wantColor)
  }

  /** Viro calls this before drawFrame, on the same thread that updates the ARCore frame. */
  private fun installFrameListener(ar: View, surface: GLSurfaceView) {
    if (!listenerInstalled.compareAndSet(false, true)) return
    surface.queueEvent {
      try {
        val field = ar.javaClass.declaredFields.firstOrNull { it.name == "mFrameListeners" } ?: return@queueEvent
        field.isAccessible = true
        val list = field.get(ar) as? MutableList<Any> ?: return@queueEvent
        val face = Class.forName("com.viro.core.FrameListener")
        var proxy: Any? = null
        proxy = java.lang.reflect.Proxy.newProxyInstance(ar.javaClass.classLoader, arrayOf(face)) { _, method, args ->
          when (method.name) {
            "onDrawFrame" -> {
              val now = System.nanoTime()
              val ref = rendererRef(ar)
              if (ref != 0L && now - latestAt > 100_000_000L && depthBusy.compareAndSet(false, true)) {
                try {
                  val packed = DepthNative.read(ref, 0)
                  if (packed.size >= 3 && packed[0].toInt() == 0) {
                    latestPacked = packed
                    latestAt = now
                  }
                } catch (_: Throwable) {
                  // The next explicit read reports the exception.
                } finally {
                  depthBusy.set(false)
                }
              }
              null
            }
            "hashCode" -> System.identityHashCode(proxy)
            "equals" -> args?.getOrNull(0) === proxy
            "toString" -> "mc-depth-frame"
            else -> null
          }
        }
        list.add(proxy)
      } catch (_: Throwable) {
        listenerInstalled.set(false)
      }
    }
  }

  private fun findArView(activity: Activity): View? {
    val root = activity.window?.decorView ?: return null
    findNamed(root, "com.viro.core.ViroViewARCore")?.let { return it }
    val navigator = findNamed(root, "com.viromedia.bridge.component.VRTARSceneNavigator") ?: return null
    val arView = navigator.javaClass.methods.firstOrNull { it.name == "getARView" && it.parameterCount == 0 }?.invoke(navigator) as? View
    if (arView != null) return arView
    return navigator.javaClass.methods.firstOrNull { it.name == "getViroView" && it.parameterCount == 0 }?.invoke(navigator) as? View
  }

  private fun rendererRef(view: View): Long {
    val renderer = view.javaClass.methods.firstOrNull { it.name == "getRenderer" && it.parameterCount == 0 }?.invoke(view)
      ?: return 0L
    var type: Class<*>? = renderer.javaClass
    while (type != null) {
      val field = type.declaredFields.firstOrNull { it.name == "mNativeRef" }
      if (field != null) {
        field.isAccessible = true
        return field.getLong(renderer)
      }
      type = type.superclass
    }
    return 0L
  }

  private fun pointsFrom(packed: FloatArray?, wantColor: Boolean = false): Map<String, Any> {
    if (packed == null || packed.size < 3) return skipped("The depth read returned nothing.")
    val status = packed[0].toInt()
    val source = when (packed[1].toInt()) {
      1 -> "arcore-raw"
      2 -> "arcore-smooth"
      3 -> "arcore-color"
      else -> "none"
    }
    val count = packed[2].toInt()
    val noted = DepthNative.detail().ifBlank { statusText(status) }
    if (wantColor && source == "arcore-color") {
      val jpeg = DepthNative.jpeg()
      val meta = DepthNative.colorMeta()
      if (jpeg.isNotEmpty() && meta.size >= 22) {
        return mapOf(
          "success" to true,
          "jpegBase64" to Base64.encodeToString(jpeg, Base64.NO_WRAP),
          "width" to meta[0].toInt(),
          "height" to meta[1].toInt(),
          "fx" to meta[2],
          "fy" to meta[3],
          "cx" to meta[4],
          "cy" to meta[5],
          "worldFromCamera" to meta.copyOfRange(6, 22).toList(),
          "source" to "arcore-frame",
          "bytes" to jpeg.size,
        )
      }
    }
    if (status != 0 || count <= 0) return skipped(noted)
    val points = ArrayList<Map<String, Float>>(count)
    var index = 3
    while (index + 2 < packed.size && points.size < count) {
      points.add(mapOf("x" to packed[index], "y" to packed[index + 1], "z" to packed[index + 2]))
      index += 3
    }
    return mapOf(
      "success" to true,
      "skipped" to false,
      "mode" to "automatic",
      "source" to source,
      "error" to "",
      "message" to "Depth image is on ($source).",
      "points" to points,
    )
  }

  private fun statusText(status: Int): String = when (status) {
    -12 -> "NotYetAvailableException: depth image is not ready for this frame"
    -11 -> "ResourceExhaustedException: too many ARCore images are still open"
    -100 -> "The ARCore session has not started"
    -101 -> "null frame: session.update has not filled the current ARCore frame"
    -107 -> "DepthMode is disabled on Viro's session"
    -102 -> "NotYetAvailableException: this depth image had no points in range"
    -103 -> "ARCore depth symbols are not loaded"
    -104 -> "The camera intrinsics are not ready"
    else -> "ArStatus $status"
  }

  fun readFrame(activity: Activity, wantColor: Boolean): Map<String, Any> {
    synchronized(gate) {
      val root = activity.window?.decorView
        ?: return skipped("The camera view is not on screen.")
      val ar = findNamed(root, "com.viro.core.ViroViewARCore")
        ?: return skipped("The AR camera is not on screen.")
      val session = findTyped(ar, "com.google.ar.core.Session", 0)
      val frame = findTyped(ar, "com.google.ar.core.Frame", 0)
        ?: return skipped("No ARCore frame is available on this tick.")
      val mode = readMode(session)
      val read = readDepth(frame)
      var color: Map<String, Any>? = null
      var colorError: String? = null
      if (wantColor) {
        var image: Any? = null
        try {
          val acquired = acquire(frame, "acquireCameraImage")
          image = acquired.image
          if (image != null) color = yuvToColor(frame, image) else colorError = acquired.error
        } finally {
          closeImage(image)
        }
      }
      val error = read.error ?: colorError
      return mapOf(
        "success" to true,
        "skipped" to (read.points.isEmpty()),
        "mode" to mode,
        "source" to read.source,
        "error" to (error ?: ""),
        "message" to if (read.points.isNotEmpty()) "Depth is on ($mode)." else (error ?: "This depth frame is not ready yet."),
        "points" to read.points,
      ) + (color ?: emptyMap())
    }
  }

  private fun readMode(session: Any?): String {
    if (session == null) return "unknown"
    return try {
      val field = session.javaClass.declaredFields.firstOrNull { it.type.name == "com.google.ar.core.Config" } ?: return "unknown"
      field.isAccessible = true
      val config = field.get(session) ?: return "unknown"
      (config as Any).javaClass.getMethod("getDepthMode").invoke(config).toString().lowercase()
    } catch (error: Exception) {
      "unknown"
    }
  }

  private data class Read(val source: String, val points: List<Map<String, Float>>, val error: String?)
  private data class Acquired(val image: Any?, val error: String?)

  private fun readDepth(frame: Any): Read {
    val raw = readImage(frame, "acquireRawDepthImage16Bits", "acquireRawDepthConfidenceImage", "arcore-raw")
    if (raw.points.isNotEmpty()) return raw
    val smooth = readImage(frame, "acquireDepthImage16Bits", null, "arcore-smooth")
    if (smooth.points.isNotEmpty()) return smooth
    return Read("none", emptyList(), smooth.error ?: raw.error)
  }

  /** Acquire, read, and close one depth image before the next image is requested. */
  private fun readImage(frame: Any, method: String, confidenceMethod: String?, source: String): Read {
    var image: Any? = null
    var confidence: Any? = null
    return try {
      val acquired = acquire(frame, method)
      image = acquired.image
      if (image == null) return Read("none", emptyList(), acquired.error)
      if (confidenceMethod != null) confidence = acquire(frame, confidenceMethod).image
      val points = unproject(frame, image, confidence)
      Read(if (points.isEmpty()) "none" else source, points, null)
    } catch (error: Exception) {
      Read("none", emptyList(), describe(error))
    } finally {
      closeImage(image)
      closeImage(confidence)
    }
  }

  private fun acquire(frame: Any, method: String): Acquired {
    return try {
      Acquired(frame.javaClass.getMethod(method).invoke(frame), null)
    } catch (error: InvocationTargetException) {
      Acquired(null, describe(error.cause ?: error))
    } catch (error: Exception) {
      Acquired(null, describe(error))
    }
  }

  private fun describe(error: Throwable): String {
    val name = error.javaClass.simpleName.ifBlank { error.javaClass.name }
    val detail = error.message?.trim().orEmpty()
    return if (detail.isEmpty()) name else "$name: $detail"
  }

  private fun unproject(frame: Any, image: Any, confidence: Any?): List<Map<String, Float>> {
    val width = image.javaClass.getMethod("getWidth").invoke(image) as Int
    val height = image.javaClass.getMethod("getHeight").invoke(image) as Int
    val planes = image.javaClass.getMethod("getPlanes").invoke(image) as Array<*>
    val plane = planes.firstOrNull() ?: return emptyList()
    val buffer = plane.javaClass.getMethod("getBuffer").invoke(plane) as ByteBuffer
    val rowStride = plane.javaClass.getMethod("getRowStride").invoke(plane) as Int
    val pixelStride = plane.javaClass.getMethod("getPixelStride").invoke(plane) as Int
    val bytes = buffer.duplicate().order(ByteOrder.LITTLE_ENDIAN)
    val confidenceBytes = confidence?.let { confidenceBuffer(it) }
    val camera = frame.javaClass.getMethod("getCamera").invoke(frame)
    val intrinsics = camera.javaClass.getMethod("getImageIntrinsics").invoke(camera)
    val focal = intrinsics.javaClass.getMethod("getFocalLength").invoke(intrinsics) as FloatArray
    val principal = intrinsics.javaClass.getMethod("getPrincipalPoint").invoke(intrinsics) as FloatArray
    val dims = intrinsics.javaClass.getMethod("getImageDimensions").invoke(intrinsics) as IntArray
    val scaleX = width.toFloat() / dims[0].coerceAtLeast(1)
    val scaleY = height.toFloat() / dims[1].coerceAtLeast(1)
    val fx = focal[0] * scaleX
    val fy = focal[1] * scaleY
    val cx = principal[0] * scaleX
    val cy = principal[1] * scaleY
    val pose = camera.javaClass.getMethod("getPose").invoke(camera)
    val points = ArrayList<Map<String, Float>>()
    val step = 8
    var y = step
    while (y < height - step && points.size < 240) {
      var x = step
      while (x < width - step && points.size < 240) {
        val depthMm = bytes.getShort(y * rowStride + x * pixelStride).toInt() and 0xFFFF
        val trusted = confidenceBytes?.let { it.get(y * it.rowStride + x).toInt() and 0xFF >= 96 } ?: true
        if (depthMm in 150..6000 && trusted) {
          val meters = depthMm / 1000f
          val cameraPoint = floatArrayOf((x - cx) * meters / fx, -(y - cy) * meters / fy, -meters)
          val world = pose.javaClass.getMethod("transformPoint", FloatArray::class.java).invoke(pose, cameraPoint) as FloatArray
          points.add(mapOf("x" to world[0], "y" to world[1], "z" to world[2]))
        }
        x += step
      }
      y += step
    }
    return points
  }

  private class Confidence(val bytes: ByteBuffer, val rowStride: Int) {
    fun get(index: Int): Byte = bytes.get(index)
  }

  private fun confidenceBuffer(image: Any): Confidence? {
    return try {
      val planes = image.javaClass.getMethod("getPlanes").invoke(image) as Array<*>
      val plane = planes.firstOrNull() ?: return null
      val buffer = (plane.javaClass.getMethod("getBuffer").invoke(plane) as ByteBuffer).duplicate()
      val rowStride = plane.javaClass.getMethod("getRowStride").invoke(plane) as Int
      Confidence(buffer, rowStride)
    } catch (_: Exception) {
      null
    }
  }

  private fun closeImage(image: Any?) {
    if (image == null) return
    try {
      image.javaClass.getMethod("close").invoke(image)
    } catch (_: Exception) {
      // Already closed.
    }
  }

  private fun findTyped(root: Any, typeName: String, depth: Int): Any? {
    if (depth > 5) return null
    if (root.javaClass.name == typeName) return root
    val fields = root.javaClass.declaredFields
    for (field in fields) {
      field.isAccessible = true
      val value = try {
        field.get(root)
      } catch (_: Exception) {
        null
      } ?: continue
      val name = value.javaClass.name
      if (name == typeName) return value
      if (depth < 4 && (name.startsWith("com.viro") || name.startsWith("com.google.ar"))) {
        findTyped(value, typeName, depth + 1)?.let { return it }
      }
    }
    return null
  }

  private fun findNamed(view: View, typeName: String): View? {
    if (view.javaClass.name == typeName) return view
    if (view is ViewGroup) {
      for (index in 0 until view.childCount) {
        findNamed(view.getChildAt(index), typeName)?.let { return it }
      }
    }
    return null
  }

  private fun yuvToColor(frame: Any, image: Any): Map<String, Any> {
    val width = image.javaClass.getMethod("getWidth").invoke(image) as Int
    val height = image.javaClass.getMethod("getHeight").invoke(image) as Int
    val planes = image.javaClass.getMethod("getPlanes").invoke(image) as Array<*>
    val yPlane = planes[0]!!
    val uPlane = planes.getOrNull(1)
    val vPlane = planes.getOrNull(2)
    val yBuffer = planeBuffer(yPlane)
    val uBuffer = uPlane?.let { planeBuffer(it) }
    val vBuffer = vPlane?.let { planeBuffer(it) }
    val step = maxOf(1, maxOf(width, height) / 960)
    val outWidth = width / step
    val outHeight = height / step
    val pixels = IntArray(outWidth * outHeight)
    for (y in 0 until outHeight) {
      for (x in 0 until outWidth) {
        val sx = x * step
        val sy = y * step
        val luma = yBuffer.get(sy, sx).toInt() and 0xFF
        val chromaU = uBuffer?.get(sy / 2, sx / 2)?.toInt()?.and(0xFF) ?: 128
        val chromaV = vBuffer?.get(sy / 2, sx / 2)?.toInt()?.and(0xFF) ?: 128
        val r = (luma + 1.402 * (chromaV - 128)).toInt().coerceIn(0, 255)
        val g = (luma - 0.344136 * (chromaU - 128) - 0.714136 * (chromaV - 128)).toInt().coerceIn(0, 255)
        val b = (luma + 1.772 * (chromaU - 128)).toInt().coerceIn(0, 255)
        pixels[y * outWidth + x] = (0xFF shl 24) or (r shl 16) or (g shl 8) or b
      }
    }
    val bitmap = Bitmap.createBitmap(pixels, outWidth, outHeight, Bitmap.Config.ARGB_8888)
    val stream = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.JPEG, 90, stream)
    val jpeg = stream.toByteArray()
    val camera = frame.javaClass.getMethod("getCamera").invoke(frame)
    val intrinsics = camera.javaClass.getMethod("getImageIntrinsics").invoke(camera)
    val focal = intrinsics.javaClass.getMethod("getFocalLength").invoke(intrinsics) as FloatArray
    val principal = intrinsics.javaClass.getMethod("getPrincipalPoint").invoke(intrinsics) as FloatArray
    val pose = camera.javaClass.getMethod("getPose").invoke(camera)
    val matrix = FloatArray(16)
    pose.javaClass.getMethod("toMatrix", FloatArray::class.java, Int::class.javaPrimitiveType).invoke(pose, matrix, 0)
    val scale = 1f / step
    return mapOf(
      "success" to true,
      "jpegBase64" to Base64.encodeToString(jpeg, Base64.NO_WRAP),
      "width" to outWidth,
      "height" to outHeight,
      "bytes" to jpeg.size,
      "fx" to focal[0] * scale,
      "fy" to focal[1] * scale,
      "cx" to principal[0] * scale,
      "cy" to principal[1] * scale,
      "worldFromCamera" to matrix.toList(),
      "source" to "arcore-yuv",
    )
  }

  private class Plane(val bytes: ByteBuffer, val rowStride: Int, val pixelStride: Int) {
    fun get(row: Int, col: Int): Byte {
      val index = row * rowStride + col * pixelStride
      if (index < 0 || index >= bytes.limit()) return 0
      return bytes.get(index)
    }
  }

  private fun planeBuffer(plane: Any): Plane {
    val buffer = (plane.javaClass.getMethod("getBuffer").invoke(plane) as ByteBuffer).duplicate().order(ByteOrder.LITTLE_ENDIAN)
    val rowStride = plane.javaClass.getMethod("getRowStride").invoke(plane) as Int
    val pixelStride = plane.javaClass.getMethod("getPixelStride").invoke(plane) as Int
    return Plane(buffer, rowStride, pixelStride)
  }

  private fun skipped(error: String): Map<String, Any> {
    return mapOf(
      "success" to true,
      "skipped" to true,
      "mode" to "waiting",
      "source" to "none",
      "error" to error,
      "message" to error,
      "points" to emptyList<Map<String, Float>>(),
    )
  }

  private fun empty(mode: String, message: String): Map<String, Any> {
    return mapOf("success" to false, "mode" to mode, "source" to "none", "message" to message, "points" to emptyList<Map<String, Float>>())
  }

  private fun depthMessage(mode: String, count: Int): String {
    return when {
      count > 0 -> "Depth is on ($mode)."
      mode == "disabled" -> "ARCore depth is turned off on this session. Overlapping photos will measure the face instead."
      mode == "unavailable" -> "No depth image is available. Overlapping photos will measure the face instead."
      else -> "Depth mode is $mode, but this frame has no depth yet. Keep moving so the phone can build it."
    }
  }
}
