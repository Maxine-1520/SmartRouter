package io.github.smartrouter.mobile;

import android.app.Activity;
import android.content.ClipData;
import android.content.ContentResolver;
import android.content.ContentValues;
import android.content.Intent;
import android.database.Cursor;
import android.net.Uri;
import android.os.Build;
import android.os.SystemClock;
import android.provider.DocumentsContract;
import android.provider.MediaStore;
import android.provider.OpenableColumns;
import android.webkit.WebResourceRequest;
import android.webkit.WebResourceResponse;
import java.io.File;
import java.io.FileInputStream;
import java.io.FileOutputStream;
import java.io.IOException;
import java.io.InputStream;
import java.io.OutputStream;
import java.util.HashMap;
import java.util.Map;
import java.util.concurrent.ConcurrentHashMap;
import java.util.concurrent.atomic.AtomicBoolean;
import okhttp3.Call;
import okhttp3.Callback;
import okhttp3.Request;
import okhttp3.Response;
import org.json.JSONObject;

/** 文件正文不经过 JS 接口。解析仍使用常规网关 API，下载只接受已解析的项目、短期文件 ID 和动作。 */
final class ArtifactTransfers {
  private final Activity activity;
  private final NativeBridge bridge;
  private final ContentResolver resolver;
  private final Map<String, Job> active = new ConcurrentHashMap<>();
  private final Map<String, File> previews = new ConcurrentHashMap<>();
  private final File cache;
  private int pickerId = 400;
  private Job picking;

  ArtifactTransfers(Activity activity, NativeBridge bridge) {
    this.activity = activity;
    this.bridge = bridge;
    resolver = activity.getContentResolver();
    cache = new File(activity.getCacheDir(), "artifacts");
    // 崩溃或系统回收后的私有残片。只清理本功能生成的临时文件。
    File[] stale = cache.listFiles();
    if (stale != null) for (File f : stale) {
      if (f.getName().startsWith("sr-") && f.getName().endsWith(".part")) f.delete();
    }
  }

  void start(JSONObject args) throws Exception {
    Job job = new Job(args);
    if (previews.containsKey(job.transferId) || active.putIfAbsent(job.transferId, job) != null) {
      throw new IllegalArgumentException("文件传输编号重复");
    }
    try { job.call.enqueue(job); }
    catch (RuntimeException e) { job.fail("无法启动传输"); }
  }

  void cancel(String transferId) {
    Job job = active.get(transferId);
    if (job != null) job.cancel();
    release(transferId);
  }

  void release(String transferId) {
    File staged = previews.remove(transferId);
    if (staged != null) staged.delete();
  }

  void clear() {
    for (Job job : active.values()) job.cancel();
    for (String id : previews.keySet()) release(id);
    ArtifactProvider.clear(activity);
  }

  /** 非导航、单次读取，固定为二进制响应。不把可执行内容挂在应用的 HTTPS 来源下。 */
  WebResourceResponse preview(WebResourceRequest req) {
    String token = null;
    for (Map.Entry<String, String> e : req.getRequestHeaders().entrySet()) {
      if ("X-SR-Preview".equalsIgnoreCase(e.getKey())) token = e.getValue();
    }
    if (!req.isForMainFrame() && "GET".equals(req.getMethod()) && token != null && token.matches("[0-9a-f]{32}")) {
      File file = previews.remove(token);
      if (file != null) {
        try {
          Map<String, String> headers = new HashMap<>();
          headers.put("Cache-Control", "no-store");
          headers.put("Content-Length", Long.toString(file.length()));
          headers.put("X-Content-Type-Options", "nosniff");
          headers.put("Content-Security-Policy", "default-src 'none'; sandbox");
          headers.put("Content-Disposition", "attachment");
          return new WebResourceResponse("application/octet-stream", null, 200, "OK", headers, new FileInputStream(file));
        } catch (IOException ignored) {
          // 访问已失效或缓存被系统清理。
        } finally { file.delete(); } // 已打开的描述符由 WebView 读完后关闭。
      }
    }
    return new WebResourceResponse("text/plain", "utf-8", 404, "Not Found", new HashMap<>(), null);
  }

  /** ACTION_CREATE_DOCUMENT 的路径只能来自系统选择器，不允许网页提供。 */
  boolean picked(int code, int result, Intent data) {
    if (picking == null || code != pickerId) return false;
    Job job = picking;
    picking = null;
    Uri target = result == Activity.RESULT_OK && data != null ? data.getData() : null;
    if (target == null || !"content".equals(target.getScheme()) || target.getAuthority() == null ||
        target.getAuthority().startsWith(activity.getPackageName() + ".")) {
      job.fail("已取消保存");
    } else {
      new Thread(() -> job.writeDocument(target), "sr-artifact-save").start();
    }
    return true;
  }

  private final class Job implements Callback {
    final String id, transferId, action, name, type, kind;
    final long expected;
    final Call call;
    final AtomicBoolean ended = new AtomicBoolean();
    volatile File staged;
    volatile ArtifactPdf pdf;
    long lastProgress;

    Job(JSONObject a) throws Exception {
      id = a.getString("id");
      transferId = a.getString("transferId");
      action = a.getString("action");
      kind = a.getString("kind");
      name = ArtifactIo.name(a.getString("name"));
      String mime = a.getString("mime");
      String projectId = a.getString("projectId"), source = a.getString("sourceProjectId"), fileId = a.getString("fileId");
      boolean preview = "preview".equals(action);
      expected = a.getLong("size");
      if (!transferId.matches("[a-f0-9]{32}") || !fileId.matches("[a-f0-9]{32}") ||
          !projectId.matches("[\\w-]+") || !source.matches("[\\w-]+") ||
          !action.matches("save|saveAs|share|preview") || !(a.get("size") instanceof Number) ||
          expected != a.getDouble("size") || expected < 0 || expected > (preview ? ArtifactIo.PREVIEW_BYTES : ArtifactIo.MAX_BYTES) ||
          !a.getString("origin").matches("https://[0-9]{1,3}(\\.[0-9]{1,3}){3}(:[0-9]+)?") ||
          !a.getString("secret").matches("[A-Za-z0-9_-]{43}")) throw new IllegalArgumentException("文件信息或权限无效");
      boolean safePreview = ("pdf".equals(kind) && "application/pdf".equals(mime))
          || ("image".equals(kind) && mime.matches("image/(png|jpeg|gif|webp)"))
          || ("text".equals(kind) && mime.matches("text/(plain|markdown)|application/json"))
          || ("csv".equals(kind) && mime.matches("text/(csv|plain)"));
      if (preview && !safePreview) throw new IllegalArgumentException("不支持此预览类型");
      type = safePreview || mime.matches("application/(zip|gzip|x-7z-compressed|msword|vnd\\.openxmlformats-officedocument\\.[a-z.]+)")
          ? mime : "application/octet-stream";
      String path = "/v1/projects/" + projectId + "/artifacts/" + fileId + (preview ? "/preview" : "/download");
      Request.Builder request = NativeBridge.authed(a, path).header("Accept-Encoding", "identity").header("Cache-Control", "no-store");
      if (!source.equals(projectId)) {
        if (!source.equals(a.optString("confirmedProjectId"))) throw new IllegalArgumentException("请确认跨项目读取");
        request.header("X-SR-Artifact-Project", source);
      }
      call = PinnedClient.http().newCall(request.get().build());
    }

    void cancel() {
      if (!ended.compareAndSet(false, true)) return;
      call.cancel();
      activity.runOnUiThread(() -> {
        if (pdf != null) pdf.dismiss();
        if (picking == this) {
          picking = null;
          try { activity.finishActivity(pickerId); } catch (RuntimeException ignored) {}
        }
      });
      finish(false, "已取消传输");
    }

    void fail(String message) {
      if (ended.compareAndSet(false, true)) finish(false, message);
    }

    void done(String actual, boolean binary) {
      if (ended.compareAndSet(false, true)) {
        finish(true, "{\"name\":" + JSONObject.quote(actual) + ",\"binary\":" + binary + "}");
      }
    }

    void removeTemp() {
      File f = staged;
      if (f != null) f.delete();
    }

    private void finish(boolean ok, String result) {
      active.remove(transferId, this);
      removeTemp();
      bridge.resolve(id, ok, result);
    }

    void progress(long n) {
      long now = SystemClock.elapsedRealtime();
      if (!ended.get() && (n == expected || now - lastProgress >= 120)) {
        lastProgress = now;
        bridge.progress(id, n);
      }
    }

    @Override public void onFailure(Call c, IOException error) {
      fail("文件传输中断，请检查网络或重新获取文件");
    }

    @Override public void onResponse(Call c, Response response) {
      try (Response res = response) {
        if (ended.get()) return;
        if (res.code() != 200) {
          String message = "文件读取失败（HTTP " + res.code() + "）";
          if (res.code() >= 400) try {
            String detail = new JSONObject(res.peekBody(8192).string()).getJSONObject("error").getString("message");
            if (!detail.isEmpty() && detail.length() <= 400) message = detail;
          } catch (Exception ignored) {}
          fail(message);
          return;
        }
        String encoding = res.header("Content-Encoding", "identity");
        if (res.isRedirect() || res.body() == null || !"identity".equalsIgnoreCase(encoding) ||
            res.body().contentLength() != expected || !Long.toString(expected).equals(res.header("Content-Length"))) {
          fail("网关返回的文件长度或编码不匹配，请重新获取");
          return;
        }
        InputStream input = res.body().byteStream();
        if ("save".equals(action) && Build.VERSION.SDK_INT >= 29) {
          saveDownloads(input);
          return;
        }
        if (!cache.isDirectory() && !cache.mkdirs() && !cache.isDirectory()) throw new IOException();
        staged = File.createTempFile("sr-", ".part", cache);
        try (OutputStream out = new FileOutputStream(staged)) {
          ArtifactIo.copy(input, out, expected, ended::get, this::progress);
        }
        if ("preview".equals(action) && "pdf".equals(kind) && !ArtifactIo.pdf(staged)) {
          fail("内容与 PDF 文件类型不匹配");
          return;
        }
        if (!ended.get()) activity.runOnUiThread(this::deliver);
      } catch (Exception e) {
        fail("未能完整接收文件，请检查网络和手机可用空间");
      } finally {
        if (ended.get()) removeTemp();
      }
    }

    private void deliver() {
      if (ended.get()) return;
      try {
        if (activity.isFinishing() || activity.isDestroyed()) { cancel(); return; }
        if ("preview".equals(action)) {
          if ("pdf".equals(kind)) {
            pdf = new ArtifactPdf(activity, staged, name, error -> {
              if (error == null) done(name, false);
              else fail(error);
            });
            if (!ended.get()) pdf.show();
          } else {
            // 交给 WebView 读取一次，在收到请求前仍由清理逻辑负责这个临时文件。
            File file = staged;
            previews.put(transferId, file);
            staged = null;
            if (ended.get()) release(transferId);
            else done(name, true);
          }
        } else if ("share".equals(action)) {
          Uri uri = ArtifactProvider.publish(activity, staged, name, type);
          staged = null;
          try {
            if (ended.get()) { ArtifactProvider.remove(activity, uri); return; }
            Intent send = new Intent(Intent.ACTION_SEND).setType(type)
                .putExtra(Intent.EXTRA_STREAM, uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION);
            send.setClipData(ClipData.newUri(resolver, name, uri));
            activity.startActivity(Intent.createChooser(send, "分享文件"));
            done(name, false);
          } catch (Exception e) {
            ArtifactProvider.remove(activity, uri);
            fail("无法打开系统分享");
          }
        } else {
          if (picking != null) { fail("请先完成上一次保存"); return; }
          picking = this;
          pickerId = pickerId >= 65000 ? 400 : pickerId + 1;
          Intent create = new Intent(Intent.ACTION_CREATE_DOCUMENT).addCategory(Intent.CATEGORY_OPENABLE)
              .setType(type).putExtra(Intent.EXTRA_TITLE, name);
          activity.startActivityForResult(create, pickerId);
        }
      } catch (Exception e) {
        if (picking == this) picking = null;
        fail("此设备无法完成操作，请重试或改用其他保存方式");
      }
    }

    /** Android 10+ 默认保存到系统 Downloads，系统决定同名副本的名称；完整写入前其他应用不可见。 */
    @android.annotation.TargetApi(29)
    private void saveDownloads(InputStream input) throws IOException {
      ContentValues values = new ContentValues();
      values.put(MediaStore.MediaColumns.DISPLAY_NAME, name);
      values.put(MediaStore.MediaColumns.MIME_TYPE, type);
      values.put(MediaStore.MediaColumns.IS_PENDING, 1);
      Uri uri = resolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, values);
      if (uri == null) throw new IOException();
      boolean committed = false;
      try {
        try (OutputStream out = resolver.openOutputStream(uri, "w")) {
          if (out == null) throw new IOException();
          ArtifactIo.copy(input, out, expected, ended::get, this::progress);
        }
        if (ended.get()) return;
        String actual = displayName(uri, false);
        values.clear();
        values.put(MediaStore.MediaColumns.IS_PENDING, 0);
        if (resolver.update(uri, values, null, null) != 1) throw new IOException();
        if (ended.compareAndSet(false, true)) {
          committed = true;
          finish(true, "{\"name\":" + JSONObject.quote(actual) + "}");
        }
      } finally {
        if (!committed) try { resolver.delete(uri, null, null); } catch (Exception ignored) {}
      }
    }

    private String displayName(Uri uri, boolean created) throws IOException {
      String[] cols = { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE };
      try (Cursor c = resolver.query(uri, cols, null, null, null)) {
        if (c != null && c.moveToFirst()) {
          int size = c.getColumnIndex(OpenableColumns.SIZE);
          if (created && size >= 0 && !c.isNull(size) && c.getLong(size) > 0) throw new IOException("不能覆盖已有文件");
          int column = c.getColumnIndex(OpenableColumns.DISPLAY_NAME);
          if (column >= 0 && !c.isNull(column)) return c.getString(column);
        }
      } catch (RuntimeException e) {
        if (created) throw new IOException("无法确认文件状态");
      }
      return name;
    }

    /** Android 8/9 或手动另存为。只有全部字节已暂存，才会请求系统创建新文档。 */
    void writeDocument(Uri uri) {
      boolean created = false, committed = false;
      try {
        String actual = displayName(uri, true);
        created = true;
        if (ended.get()) return;
        try (InputStream in = new FileInputStream(staged); OutputStream out = resolver.openOutputStream(uri, "w")) {
          if (out == null) throw new IOException();
          ArtifactIo.copy(in, out, expected, ended::get, n -> {});
        }
        if (ended.compareAndSet(false, true)) {
          committed = true;
          finish(true, "{\"name\":" + JSONObject.quote(actual) + "}");
        }
      } catch (Exception e) {
        fail("无法完成另存为，请指定空白的新文件或检查可用空间");
      } finally {
        if (created && !committed) try { DocumentsContract.deleteDocument(resolver, uri); } catch (Exception ignored) {}
      }
    }
  }
}
