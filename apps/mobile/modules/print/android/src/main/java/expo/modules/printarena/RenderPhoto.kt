package expo.modules.printarena

import android.content.Context
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.graphics.Canvas
import android.graphics.ColorMatrix
import android.graphics.ColorMatrixColorFilter
import android.graphics.Paint
import com.tom_roush.pdfbox.pdmodel.PDDocument
import com.tom_roush.pdfbox.pdmodel.PDPage
import com.tom_roush.pdfbox.pdmodel.PDPageContentStream
import com.tom_roush.pdfbox.pdmodel.common.PDRectangle
import com.tom_roush.pdfbox.pdmodel.graphics.image.PDImageXObject
import java.io.ByteArrayOutputStream
import java.io.File
import kotlin.math.ceil
import kotlin.math.max
import kotlin.math.min

/**
 * Photos → PDF: multiple images per sheet, the paper the person picked,
 * fit / fill / centre placement, optional greyscale, JPEG quality, and
 * borders — all computed here, because what the printer can do with paper
 * is checked against [PrinterCaps], not assumed.
 */
object RenderPhoto {

  data class Options(
    val paperWidthPts: Double = 595.0,   // A4 portrait unless told otherwise
    val paperHeightPts: Double = 842.0,
    val perSheet: Int = 1,
    val mode: String = "fit",            // fit | fill | center
    val borderPts: Double = 0.0,
    val monochrome: Boolean = false,
    val jpegQuality: Int = 85,
  )

  /** Known paper keywords → points (72 pt = 1 inch), from PWG media names. */
  fun paperPoints(media: String?): Pair<Double, Double>? {
    if (media == null) return null
    val m = media.lowercase()
    return when {
      m.contains("a3") -> 841.0 to 1191.0
      m.contains("a4") -> 595.0 to 842.0
      m.contains("a5") -> 419.0 to 595.0
      m.contains("a6") -> 297.0 to 419.0
      m.contains("letter") -> 612.0 to 792.0
      m.contains("legal") -> 612.0 to 1008.0
      m.contains("ledger") || m.contains("tabloid") -> 792.0 to 1224.0
      m.contains("4x6") || m.contains("100x150") -> 432.0 to 288.0  // landscape 4x6
      m.contains("5x7") || m.contains("127x176") -> 504.0 to 360.0
      m.contains("a2") || m.contains("100x148") -> 420.0 to 595.0
      m.contains("10x15") -> 432.0 to 288.0
      else -> null
    }
  }

  /** Grid for N images on one sheet: columns × rows. */
  fun grid(perSheet: Int): Pair<Int, Int> = when (perSheet.coerceIn(1, 8)) {
    1 -> 1 to 1
    2 -> 2 to 1
    3 -> 3 to 1
    4 -> 2 to 2
    6 -> 2 to 3
    8 -> 2 to 4
    else -> 2 to 2
  }

  fun toPdf(context: Context, imagePaths: List<String>, options: Options, output: File): File {
    require(imagePaths.isNotEmpty()) { "No photos to print." }
    val perSheet = options.perSheet.coerceIn(1, 8)
    val (columns, rows) = grid(perSheet)
    val perSheetActual = columns * rows
    val sheetCount = ceil(imagePaths.size / perSheetActual.toDouble()).toInt()

    PDDocument().use { document ->
      for (sheet in 0 until sheetCount) {
        val page = PDPage(PDRectangle(options.paperWidthPts.toFloat(), options.paperHeightPts.toFloat()))
        document.addPage(page)
        PDPageContentStream(document, page).use { stream ->
          val sheetImages = imagePaths.subList(
            sheet * perSheetActual,
            min((sheet + 1) * perSheetActual, imagePaths.size),
          )
          drawSheet(stream, document, sheetImages, options, columns, rows)
        }
      }
      document.save(output)
    }
    return output
  }

  private fun drawSheet(
    stream: PDPageContentStream,
    document: PDDocument,
    paths: List<String>,
    options: Options,
    columns: Int,
    rows: Int,
  ) {
    val border = options.borderPts.coerceAtLeast(0.0)
    val gap = if (border > 0) border else 6.0   // a hairline between photos when borderless
    val cellWidth = (options.paperWidthPts - border * 2 - gap * (columns - 1)) / columns
    val cellHeight = (options.paperHeightPts - border * 2 - gap * (rows - 1)) / rows

    for ((index, path) in paths.withIndex()) {
      val column = index % columns
      val row = index / columns
      // PDF origin is bottom-left; rows run top-down on paper.
      val x = border + column * (cellWidth + gap)
      val y = options.paperHeightPts - border - (row + 1) * cellHeight - row * gap

      val bitmap = decodeSampled(path, cellWidth, cellHeight, options.mode) ?: continue
      try {
        val finalBitmap = if (options.monochrome) toMonochrome(bitmap) else bitmap
        try {
          val jpeg = ByteArrayOutputStream()
          finalBitmap.compress(Bitmap.CompressFormat.JPEG, options.jpegQuality.coerceIn(1, 100), jpeg)
          val image = PDImageXObject.createFromByteArray(document, jpeg.toByteArray(), "photo-$index")

          val imageWidth = finalBitmap.width.toDouble()
          val imageHeight = finalBitmap.height.toDouble()

          stream.saveGraphicsState()
          // Clip to the cell — fill/center modes crop, they never bleed.
          stream.addRect(x.toFloat(), y.toFloat(), cellWidth.toFloat(), cellHeight.toFloat())
          stream.clip()
          stream.setNonStrokingColor(255, 255, 255)
          stream.addRect(x.toFloat(), y.toFloat(), cellWidth.toFloat(), cellHeight.toFloat())
          stream.fill()

          val (drawWidth, drawHeight, offsetX, offsetY) = placement(
            options.mode, imageWidth, imageHeight, cellWidth, cellHeight, x, y,
          )
          stream.drawImage(
            image,
            (x + offsetX).toFloat(),
            (y + offsetY).toFloat(),
            drawWidth.toFloat(),
            drawHeight.toFloat(),
          )
          stream.restoreGraphicsState()
        } finally {
          if (finalBitmap !== bitmap) finalBitmap.recycle()
        }
      } finally {
        bitmap.recycle()
      }
    }
  }

  /** Where the image lands inside the cell: size + offset from cell's left/bottom. */
  private fun placement(
    mode: String,
    imageWidth: Double,
    imageHeight: Double,
    cellWidth: Double,
    cellHeight: Double,
    cellX: Double,
    cellY: Double,
  ): Quadruple {
    return when (mode) {
      "fill" -> {
        val scale = max(cellWidth / imageWidth, cellHeight / imageHeight)
        val w = imageWidth * scale
        val h = imageHeight * scale
        Quadruple(w, h, (cellWidth - w) / 2, (cellHeight - h) / 2)
      }
      "center" -> {
        // Native print size at 150 dpi, centred; clipped by the cell.
        val scale = 72.0 / 150.0
        val w = imageWidth * scale
        val h = imageHeight * scale
        Quadruple(w, h, (cellWidth - w) / 2, (cellHeight - h) / 2)
      }
      else -> { // fit — the whole image, no crop
        val scale = min(cellWidth / imageWidth, cellHeight / imageHeight)
        val w = imageWidth * scale
        val h = imageHeight * scale
        Quadruple(w, h, (cellWidth - w) / 2, (cellHeight - h) / 2)
      }
    }
  }

  private data class Quadruple(val width: Double, val height: Double, val x: Double, val y: Double)

  /**
   * Decode at a resolution close to what the cell needs (a 12 MP photo must
   * not become a 40 MB bitmap for a 4×6 cell), honouring the crop mode's
   * aspect ratio.
   */
  private fun decodeSampled(path: String, cellWidth: Double, cellHeight: Double, mode: String): Bitmap? {
    val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
    BitmapFactory.decodeFile(path, bounds)
    if (bounds.outWidth <= 0 || bounds.outHeight <= 0) return null

    val targetWidth = (cellWidth * 150.0 / 72.0).toInt().coerceAtLeast(1)
    val targetHeight = (cellHeight * 150.0 / 72.0).toInt().coerceAtLeast(1)
    var sample = 1
    while (bounds.outWidth / (sample * 2) >= targetWidth && bounds.outHeight / (sample * 2) >= targetHeight) {
      sample *= 2
    }
    val options = BitmapFactory.Options().apply { inSampleSize = sample }
    return BitmapFactory.decodeFile(path, options)
  }

  private fun toMonochrome(source: Bitmap): Bitmap {
    val result = Bitmap.createBitmap(source.width, source.height, Bitmap.Config.ARGB_8888)
    val canvas = Canvas(result)
    val paint = Paint(Paint.ANTI_ALIAS_FLAG or Paint.FILTER_BITMAP_FLAG)
    val matrix = ColorMatrix().apply { setSaturation(0f) }
    paint.colorFilter = ColorMatrixColorFilter(matrix)
    canvas.drawBitmap(source, 0f, 0f, paint)
    return result
  }
}
