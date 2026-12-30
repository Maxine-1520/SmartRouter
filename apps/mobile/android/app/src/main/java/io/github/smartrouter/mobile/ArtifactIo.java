package io.github.smartrouter.mobile;

import java.io.File;
import java.io.FileInputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.util.function.BooleanSupplier;
import java.util.function.LongConsumer;

/** 流式计数以 long 为准。网络和系统文档写入两次都要核对完整性、响应取消。 */
final class ArtifactIo {
  static final long MAX_BYTES = 4L * 1024 * 1024 * 1024;
  static final long PREVIEW_BYTES = 16L * 1024 * 1024;
  private ArtifactIo() {}

  static String name(String value) {
    if (value.isEmpty() || value.length() > 4096 || ".".equals(value) || "..".equals(value) || value.matches("(?s).*[/\\\\:*?\"<>|\\p{Cntrl}\\u202a-\\u202e\\u2066-\\u2069].*")) {
      throw new IllegalArgumentException("无效的文件名");
    }
    // 给系统添加的重名后缀留出空间，截短时保留扩展名。
    if (value.getBytes(StandardCharsets.UTF_8).length <= 230) return value;
    int dot = value.lastIndexOf('.');
    String ext = dot > 0 && value.length() - dot <= 20 ? value.substring(dot) : "";
    String base = value.substring(0, value.length() - ext.length());
    int end = 0;
    while (end < base.length()) {
      int next = base.offsetByCodePoints(end, 1);
      if ((base.substring(0, next) + ext).getBytes(StandardCharsets.UTF_8).length > 230) break;
      end = next;
    }
    return base.substring(0, end) + ext;
  }

  static boolean pdf(File file) throws IOException {
    try (InputStream in = new FileInputStream(file)) {
      for (int b : new int[] { '%', 'P', 'D', 'F', '-' }) if (in.read() != b) return false;
      return true;
    }
  }

  static void copy(InputStream input, OutputStream out, long expected, BooleanSupplier canceled, LongConsumer progress) throws IOException {
    if (expected < 0 || expected > MAX_BYTES) throw new IOException("文件超过大小限制");
    long count = 0;
    byte[] buffer = new byte[64 * 1024];
    while (true) {
      if (canceled.getAsBoolean()) throw new IOException("已取消");
      int n = input.read(buffer);
      if (n == -1) break;
      if (n > expected - count || n == 0) throw new IOException("文件长度不匹配");
      if (canceled.getAsBoolean()) throw new IOException("已取消");
      out.write(buffer, 0, n);
      count += n;
      progress.accept(count);
    }
    if (count != expected || canceled.getAsBoolean()) throw new IOException("文件传输中断");
    out.flush();
  }
}
