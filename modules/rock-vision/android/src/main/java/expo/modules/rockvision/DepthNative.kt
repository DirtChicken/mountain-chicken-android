package expo.modules.rockvision

object DepthNative {
  init {
    System.loadLibrary("rockvision_depth")
  }

  /** Packed as status, source, count, then x,y,z triples. Called on the GL thread. wantColor 1 also grabs the same frame's photo. */
  external fun read(nativeRef: Long, wantColor: Int): FloatArray
  external fun detail(): String
  external fun jpeg(): ByteArray
  external fun colorMeta(): FloatArray
}
