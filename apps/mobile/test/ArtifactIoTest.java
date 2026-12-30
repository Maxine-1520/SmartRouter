package io.github.smartrouter.mobile;

import java.io.ByteArrayInputStream;
import java.io.ByteArrayOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Arrays;
import java.util.Random;
import java.util.concurrent.atomic.AtomicLong;

/** 不依赖设备或签名，直接运行 Android 用到的字节流和文件名逻辑。 */
public final class ArtifactIoTest {
  private static void verify(boolean value) {
    if (!value) throw new AssertionError();
  }

  private static void failure(byte[] data, long size, boolean cancel) {
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    try {
      ArtifactIo.copy(new ByteArrayInputStream(data), out, size, () -> cancel && out.size() > 0, n -> {});
      throw new AssertionError("未拒绝异常文件");
    } catch (IOException expected) {
      if (cancel) verify(out.size() < data.length);
      if (size >= 0) verify(out.size() <= size);
    }
  }

  public static void main(String[] args) throws Exception {
    byte[] data = new byte[400_003];
    new Random(18).nextBytes(data);
    ByteArrayOutputStream out = new ByteArrayOutputStream();
    AtomicLong progress = new AtomicLong();
    ArtifactIo.copy(new ByteArrayInputStream(data), out, data.length, () -> false, n -> verify(progress.getAndSet(n) < n));
    verify(progress.get() == data.length && Arrays.equals(data, out.toByteArray()));
    ArtifactIo.copy(InputStream.nullInputStream(), OutputStream.nullOutputStream(), 0, () -> false, n -> {});
    failure(data, data.length - 1, false);
    failure(data, data.length + 1, false);
    failure(data, ArtifactIo.MAX_BYTES + 1, false);
    failure(data, -1, false);
    failure(data, data.length, true);

    // 模拟超 2 GiB 的流，不分配大数组或落盘，确认计数无 32 位溢出。
    long total = ArtifactIo.MAX_BYTES;
    InputStream virtual = new InputStream() {
      long remaining = total;
      public int read() { throw new AssertionError(); }
      public int read(byte[] b, int off, int len) {
        int n = (int) Math.min(remaining, len);
        remaining -= n;
        return n == 0 ? -1 : n;
      }
    };
    ArtifactIo.copy(virtual, OutputStream.nullOutputStream(), total, () -> false, progress::set);
    verify(total == 4294967296L && progress.get() == total);
    String original = "海报 初稿.pdf";
    verify(original.equals(ArtifactIo.name(original)));
    String longName = ArtifactIo.name("文件名📝".repeat(100) + ".pdf");
    verify(longName.getBytes(StandardCharsets.UTF_8).length <= 230 && longName.endsWith(".pdf"));
    for (String invalid : new String[] { "../p", "x\\y", "a\r\nb", "..", "", "\u202ehidden" }) {
      try { ArtifactIo.name(invalid); throw new AssertionError("非法名称"); }
      catch (IllegalArgumentException expected) {}
    }
    Path pdf = Path.of(args[0], "sample.pdf");
    Files.writeString(pdf, "<html>");
    verify(!ArtifactIo.pdf(pdf.toFile()));
    Files.writeString(pdf, "%PDF-1.7");
    verify(ArtifactIo.pdf(pdf.toFile()));
    System.out.println("PASS Android stream fidelity, truncation, overflow, cancellation, 4 GiB accounting, names and PDF header");
  }
}
