package io.github.smartrouter.mobile;

import android.app.Activity;
import android.app.Dialog;
import android.graphics.Bitmap;
import android.graphics.Color;
import android.graphics.pdf.PdfRenderer;
import android.os.ParcelFileDescriptor;
import android.view.Gravity;
import android.view.ViewGroup;
import android.widget.Button;
import android.widget.HorizontalScrollView;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.ScrollView;
import android.widget.TextView;
import java.io.File;
import java.io.IOException;
import java.util.concurrent.ExecutorService;
import java.util.concurrent.Executors;
import java.util.function.Consumer;

/** 部分 WebView 没有 PDF 阅读器。系统组件只栅格化当前页，不加载外部阅读器，不运行文档中的脚本。 */
final class ArtifactPdf {
  private final Activity owner;
  private final File source;
  private final Dialog dialog;
  private final ExecutorService worker = Executors.newSingleThreadExecutor();
  private final Consumer<String> complete;
  private final Button previous, next;
  private final TextView label;
  private final ImageView image;
  private final HorizontalScrollView horizontal;
  private final ScrollView vertical;
  private int pageIndex;
  private volatile boolean closed;
  private String failure;

  ArtifactPdf(Activity activity, File file, String name, Consumer<String> onDismiss) {
    owner = activity;
    source = file;
    complete = onDismiss;
    dialog = new Dialog(activity);
    dialog.setTitle(name);
    LinearLayout root = new LinearLayout(activity);
    root.setOrientation(LinearLayout.VERTICAL);
    label = new TextView(activity);
    label.setGravity(Gravity.CENTER);
    label.setPadding(8, 12, 8, 12);
    root.addView(label);
    horizontal = new HorizontalScrollView(activity);
    horizontal.setFillViewport(true);
    vertical = new ScrollView(activity);
    vertical.setFillViewport(true);
    image = new ImageView(activity);
    image.setScaleType(ImageView.ScaleType.FIT_CENTER);
    image.setContentDescription(name);
    vertical.addView(image);
    horizontal.addView(vertical);
    root.addView(horizontal, new LinearLayout.LayoutParams(-1, 0, 1));
    LinearLayout bar = new LinearLayout(activity);
    previous = button(bar, "上一页", () -> render(pageIndex - 1));
    next = button(bar, "下一页", () -> render(pageIndex + 1));
    button(bar, "关闭", this::dismiss);
    root.addView(bar);
    dialog.setContentView(root);
    dialog.setOnDismissListener(d -> {
      closed = true;
      image.setImageDrawable(null);
      worker.shutdownNow();
      complete.accept(failure);
    });
  }

  private Button button(LinearLayout bar, String title, Runnable action) {
    Button button = new Button(owner);
    button.setText(title);
    button.setOnClickListener(v -> action.run());
    bar.addView(button, new LinearLayout.LayoutParams(0, -2, 1));
    return button;
  }

  void show() {
    dialog.show();
    if (dialog.getWindow() != null) dialog.getWindow().setLayout(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT);
    render(0);
  }

  void dismiss() {
    if (dialog.isShowing()) dialog.dismiss();
  }

  private void render(int index) {
    if (closed) return;
    previous.setEnabled(false);
    next.setEnabled(false);
    label.setText("正在读取第 " + (index + 1) + " 页…");
    image.setImageDrawable(null);
    image.setOnClickListener(null);
    worker.execute(() -> {
      try (ParcelFileDescriptor input = ParcelFileDescriptor.open(source, ParcelFileDescriptor.MODE_READ_ONLY);
           PdfRenderer pdf = new PdfRenderer(input);
           PdfRenderer.Page page = pdf.openPage(index)) {
        if (closed) return;
        int w = page.getWidth(), h = page.getHeight(), count = pdf.getPageCount();
        if (w <= 0 || h <= 0) throw new IOException("无效的页面");
        double scale = Math.min(2400d / Math.max(w, h), Math.sqrt(4_000_000d / ((double) w * h)));
        Bitmap bitmap = Bitmap.createBitmap(Math.max(1, (int) (w * scale)), Math.max(1, (int) (h * scale)), Bitmap.Config.ARGB_8888);
        bitmap.eraseColor(Color.WHITE);
        page.render(bitmap, null, null, PdfRenderer.Page.RENDER_MODE_FOR_DISPLAY);
        owner.runOnUiThread(() -> {
          if (closed) { bitmap.recycle(); return; }
          pageIndex = index;
          image.setImageBitmap(bitmap);
          zoom(false, bitmap);
          image.setOnClickListener(v -> zoom(!image.isSelected(), bitmap));
          label.setText((index + 1) + " / " + count + "   ·   点击页面缩放");
          previous.setEnabled(index > 0);
          next.setEnabled(index + 1 < count);
        });
      } catch (Exception | OutOfMemoryError e) {
        owner.runOnUiThread(() -> {
          if (closed) return;
          failure = "无法预览此 PDF，可能已损坏、加密或页面过大";
          dismiss();
        });
      }
    });
  }

  private void zoom(boolean expanded, Bitmap bitmap) {
    image.setSelected(expanded);
    ViewGroup.LayoutParams p = image.getLayoutParams();
    p.width = expanded ? bitmap.getWidth() : ViewGroup.LayoutParams.MATCH_PARENT;
    p.height = expanded ? bitmap.getHeight() : ViewGroup.LayoutParams.MATCH_PARENT;
    image.setLayoutParams(p);
    horizontal.scrollTo(0, 0);
    vertical.scrollTo(0, 0);
  }
}
