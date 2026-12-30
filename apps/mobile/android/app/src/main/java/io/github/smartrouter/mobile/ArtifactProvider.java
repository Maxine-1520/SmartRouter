package io.github.smartrouter.mobile;

import android.content.ContentProvider;
import android.content.ContentValues;
import android.content.Context;
import android.content.Intent;
import android.database.Cursor;
import android.database.MatrixCursor;
import android.net.Uri;
import android.os.Handler;
import android.os.Looper;
import android.os.ParcelFileDescriptor;
import android.provider.OpenableColumns;
import java.io.File;
import java.io.FileNotFoundException;
import java.util.Map;
import java.util.UUID;
import java.util.concurrent.ConcurrentHashMap;

/** 分享仅授予一个随机 URI 的只读权限。URI 不包含文件名或路径，也不提供目录遍历。 */
public final class ArtifactProvider extends ContentProvider {
  private static final class Shared {
    final File file;
    final String name, type;
    Shared(File file, String name, String type) {
      this.file = file;
      this.name = name;
      this.type = type;
    }
  }

  private static final Map<Uri, Shared> shares = new ConcurrentHashMap<>();

  static Uri publish(Context ctx, File file, String name, String type) {
    Context app = ctx.getApplicationContext();
    Uri uri = Uri.parse("content://" + app.getPackageName() + ".artifacts/" + UUID.randomUUID());
    shares.put(uri, new Shared(file, name, type));
    new Handler(Looper.getMainLooper()).postDelayed(() -> remove(app, uri), 30 * 60_000L);
    return uri;
  }

  static void remove(Context ctx, Uri uri) {
    Shared item = shares.remove(uri);
    if (item == null) return;
    try { ctx.revokeUriPermission(uri, Intent.FLAG_GRANT_READ_URI_PERMISSION); } catch (RuntimeException ignored) {}
    item.file.delete();
  }

  static void clear(Context context) {
    for (Uri uri : shares.keySet()) remove(context, uri);
  }

  @Override public boolean onCreate() { return true; }

  @Override public ParcelFileDescriptor openFile(Uri uri, String mode) throws FileNotFoundException {
    Shared item = shares.get(uri);
    if (item == null || !"r".equals(mode)) throw new FileNotFoundException("文件不可用");
    return ParcelFileDescriptor.open(item.file, ParcelFileDescriptor.MODE_READ_ONLY);
  }

  @Override public String getType(Uri uri) {
    Shared item = shares.get(uri);
    return item == null ? null : item.type;
  }

  @Override public Cursor query(Uri uri, String[] projection, String selection, String[] args, String sort) {
    Shared item = shares.get(uri);
    if (item == null) return null;
    String[] columns = projection == null ? new String[] { OpenableColumns.DISPLAY_NAME, OpenableColumns.SIZE } : projection;
    MatrixCursor cursor = new MatrixCursor(columns);
    MatrixCursor.RowBuilder row = cursor.newRow();
    for (String column : columns) {
      if (OpenableColumns.DISPLAY_NAME.equals(column)) row.add(item.name);
      else if (OpenableColumns.SIZE.equals(column)) row.add(item.file.length());
      else row.add(null);
    }
    return cursor;
  }

  @Override public Uri insert(Uri uri, ContentValues values) { throw new UnsupportedOperationException(); }
  @Override public int delete(Uri uri, String selection, String[] args) { return 0; }
  @Override public int update(Uri uri, ContentValues values, String selection, String[] args) { return 0; }
}
