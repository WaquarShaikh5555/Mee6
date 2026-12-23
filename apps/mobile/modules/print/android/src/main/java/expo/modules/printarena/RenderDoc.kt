package expo.modules.printarena

import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.text.TextPaint
import android.graphics.Typeface
import android.text.Layout
import android.text.SpannableStringBuilder
import android.text.StaticLayout
import android.text.style.StyleSpan
import android.util.Xml
import com.tom_roush.pdfbox.pdmodel.PDDocument
import com.tom_roush.pdfbox.pdmodel.PDPage
import com.tom_roush.pdfbox.pdmodel.common.PDRectangle
import com.tom_roush.pdfbox.pdmodel.graphics.image.PDImageXObject
import org.xmlpull.v1.XmlPullParser
import java.io.ByteArrayOutputStream
import java.io.File
import java.util.zip.ZipFile
import kotlin.math.max

/**
 * Documents → PDF: plain text, DOCX, XLSX and PPTX.
 *
 * The office formats are parsed here with the platform's own XML pull
 * parser over the unzipped parts — no office library, because the well-known
 * ones do not run on Android (StAX/xmlbeans are missing from the platform)
 * and a library that half-works would half-print. What we extract is the
 * content a person expects on paper: paragraphs, bold runs, headings,
 * tables, sheet cells, slide text in place. Layout is honest about being a
 * re-flow: complex desktop formatting (text boxes anchored in strange
 * places, charts, images inside slides) does not come along, and
 * [docs/PRINT.md](the module docs) say so.
 *
 * Legacy binary `.doc` / `.xls` / `.ppt` are refused before this code runs
 * (see ShareReceiver) with instructions to re-save in the modern format.
 */
object RenderDoc {

  private const val DPI = 150.0
  private const val BODY_PT = 11f

  data class Block(
    val text: CharSequence,
    val bold: Boolean = false,
    val mono: Boolean = false,
    val scale: Float = 1f,
    val xPt: Float? = null,
    val yPt: Float? = null,
    val widthPt: Float? = null,
    val pageBreakBefore: Boolean = false,
    val spaceBeforePt: Float = 0f,
  )

  fun toPdf(context: Context, path: String, mime: String, output: File): File {
    val file = File(path)
    if (!file.exists()) throw RenderException("The file to print is missing.")
    val blocks = when {
      mime.startsWith("text/") || mime == "text/plain" -> fromText(file.readText())
      mime.endsWith("wordprocessingml.document") || file.name.endsWith(".docx", true) -> fromDocx(file)
      mime.endsWith("spreadsheetml.sheet") || file.name.endsWith(".xlsx", true) -> fromXlsx(file)
      mime.endsWith("presentationml.presentation") || file.name.endsWith(".pptx", true) -> fromPptx(file)
      mime == "application/pdf" -> throw RenderException("That file is already a PDF.")
      else -> throw RenderException("“${file.name}” ($mime) is not a format this app can print.")
    }
    if (blocks.isEmpty() || blocks.all { it.text.isBlank() }) {
      throw RenderException("There is no printable text in “${file.name}”.")
    }
    return render(blocks, output)
  }

  /* ------------------------------------------------------------ text --- */

  fun fromText(text: String): List<Block> {
    val normalized = text.replace("\r\n", "\n").replace('\r', '\n')
    return normalized.lines().map { line ->
      Block(text = line, mono = true, spaceBeforePt = 0f)
    }.ifEmpty { listOf(Block("")) }
  }

  /* ------------------------------------------------------------- docx --- */

  private fun fromDocx(file: File): List<Block> {
    val xml = zipEntry(file, "word/document.xml")
      ?: throw RenderException("“${file.name}” has no document body — it may be corrupt.")
    val blocks = ArrayList<Block>()
    val parser = parserFor(xml)

    var inParagraph = false
    var inTable = false
    var inRow = false
    val rowCells = ArrayList<StringBuilder>()
    var cell: StringBuilder? = null
    val paragraph = SpannableStringBuilder()
    var paragraphStyle: String? = null
    var paragraphBold = false
    var runBold = false
    var numbered = false

    fun flushParagraph() {
      if (!inParagraph) return
      val hasText = paragraph.isNotBlank() || numbered
      if (hasText) {
        val heading = paragraphStyle?.startsWith("Heading", ignoreCase = true) == true ||
          paragraphStyle?.startsWith("Title", ignoreCase = true) == true
        val text: CharSequence = if (numbered && paragraph.isNotBlank()) "• $paragraph" else paragraph
        blocks += Block(
          text = text,
          bold = heading || paragraphBold,
          scale = when {
            paragraphStyle?.startsWith("Title", true) == true -> 1.8f
            paragraphStyle?.startsWith("Heading1", true) == true -> 1.5f
            paragraphStyle?.startsWith("Heading2", true) == true -> 1.3f
            paragraphStyle?.startsWith("Heading", true) == true -> 1.15f
            else -> 1f
          },
          spaceBeforePt = if (blocks.isNotEmpty()) 6f else 0f,
        )
      }
      paragraph.clear()
      paragraphStyle = null
      paragraphBold = false
      numbered = false
      inParagraph = false
    }

    var event = parser.eventType
    while (event != XmlPullParser.END_DOCUMENT) {
      when (event) {
        XmlPullParser.START_TAG -> when (parser.name) {
          "tbl" -> { flushParagraph(); inTable = true }
          "tr" -> { inRow = true; rowCells.clear() }
          "tc" -> { cell = StringBuilder() }
          "p" -> {
            flushParagraph()
            inParagraph = true
            runBold = false
            paragraphStyle = null
          }
          "pStyle" -> paragraphStyle = parser.attr("val")
          "numPr" -> numbered = true
          "b" -> {
            val value = parser.attr("val")
            runBold = value == null || !value.equals("0", true) && !value.equals("false", true)
            if (inParagraph) paragraphBold = paragraphBold || runBold
          }
          "t" -> {
            val text = parser.nextText() ?: ""
            if (inParagraph) {
              if (runBold) {
                val start = paragraph.length
                paragraph.append(text)
                paragraph.setSpan(StyleSpan(android.graphics.Typeface.BOLD), start, paragraph.length,
                  SpannableStringBuilder.SPAN_EXCLUSIVE_EXCLUSIVE)
              } else {
                paragraph.append(text)
              }
            } else if (cell != null) {
              cell?.append(text)
            }
            event = XmlPullParser.END_TAG // nextText() already consumed to end tag
          }
          "br" -> { if (inParagraph) paragraph.append('\n') }
          "tab" -> { if (inParagraph) paragraph.append('\t') }
        }
        XmlPullParser.END_TAG -> when (parser.name) {
          "p" -> flushParagraph()
          "tc" -> {
            rowCells.add(cell ?: StringBuilder())
            cell = null
          }
          "tr" -> {
            if (inRow && rowCells.isNotEmpty()) {
              val line = rowCells.joinToString("  ") { it.toString().trim() }
              blocks += Block(text = line, mono = false, spaceBeforePt = 2f)
            }
            inRow = false
            rowCells.clear()
          }
          "tbl" -> inTable = false
        }
      }
      event = parser.next()
    }
    flushParagraph()
    if (inTable && rowCells.isNotEmpty()) {
      blocks += Block(text = rowCells.joinToString("  "), spaceBeforePt = 2f)
    }
    return blocks
  }

  /* ------------------------------------------------------------- xlsx --- */

  private fun fromXlsx(file: File): List<Block> {
    val shared = ArrayList<String>()
    zipEntry(file, "xl/sharedStrings.xml")?.let { entry ->
      val parser = parserFor(entry)
      var inItem = false
      val item = StringBuilder()
      var event = parser.eventType
      while (event != XmlPullParser.END_DOCUMENT) {
        when (event) {
          XmlPullParser.START_TAG -> when (parser.name) {
            "si" -> { inItem = true; item.clear() }
            "t" -> if (inItem) item.append(parser.nextText() ?: "")
          }
          XmlPullParser.END_TAG -> when (parser.name) {
            "si" -> { shared.add(item.toString()); inItem = false }
          }
        }
        event = parser.next()
      }
    }

    val sheetNames = ArrayList<String>()
    zipEntry(file, "xl/workbook.xml")?.let { entry ->
      val parser = parserFor(entry)
      var event = parser.eventType
      while (event != XmlPullParser.END_DOCUMENT) {
        if (event == XmlPullParser.START_TAG && parser.name == "sheet") {
          sheetNames.add(parser.attr("name") ?: "Sheet")
        }
        event = parser.next()
      }
    }

    val sheetEntries = ZipFile(file).use { zip ->
      zip.entries().asSequence()
        .filter { !it.isDirectory && it.name.matches(Regex("xl/worksheets/sheet\\d+\\.xml")) }
        .sortedBy { it.name }
        .map { it.name }
        .toList()
    }
    if (sheetEntries.isEmpty()) throw RenderException("“${file.name}” has no readable sheets.")

    val blocks = ArrayList<Block>()
    for ((index, sheetName) in sheetEntries.withIndex()) {
      if (index > 0) blocks += Block(text = "", pageBreakBefore = true)
      val title = if (sheetNames.size == sheetEntries.size) sheetNames[index] else "Sheet ${index + 1}"
      blocks += Block(text = title, bold = true, scale = 1.3f, spaceBeforePt = 0f)

      val rows = LinkedHashMap<Int, HashMap<Int, String>>()
      var maxColumn = 0
      val sheetXml = zipEntry(file, sheetName) ?: continue
      val parser = parserFor(sheetXml)
      var currentRow = -1
      var currentColumn = -1
      var cellType: String? = null
      var cellReference: String? = null
      val cellValue = StringBuilder()
      var inValue = false

      var event = parser.eventType
      while (event != XmlPullParser.END_DOCUMENT) {
        when (event) {
          XmlPullParser.START_TAG -> when (parser.name) {
            "row" -> currentRow = (parser.attr("r")?.toIntOrNull() ?: (currentRow + 2)) - 1
            "c" -> {
              cellReference = parser.attr("r")
              cellType = parser.attr("t")
              currentColumn = columnIndexOf(cellReference) ?: (currentColumn + 1)
              cellValue.clear()
            }
            "v" -> { inValue = true; cellValue.append(parser.nextText() ?: ""); inValue = false }
            "t" -> if (cellType == "inlineStr") cellValue.append(parser.nextText() ?: "")
          }
          XmlPullParser.END_TAG -> when (parser.name) {
            "c" -> {
              if (currentRow >= 0 && currentColumn >= 0) {
                val raw = cellValue.toString()
                val text = when (cellType) {
                  "s" -> raw.toIntOrNull()?.let { shared.getOrNull(it) } ?: raw
                  "inlineStr" -> raw
                  "str" -> raw
                  else -> raw // numbers and booleans read as themselves
                }
                if (text.isNotEmpty()) {
                  val row = rows.getOrPut(currentRow) { HashMap() }
                  row[currentColumn] = text
                  maxColumn = max(maxColumn, currentColumn)
                }
              }
              cellType = null
            }
            "row" -> currentRow = -1
          }
        }
        event = parser.next()
      }

      if (rows.isEmpty()) {
        blocks += Block(text = "(empty sheet)", scale = 0.9f, spaceBeforePt = 4f)
        continue
      }
      // Column widths: the longest value per column, capped so one column
      // cannot run a whole sheet off the page.
      val widths = IntArray(maxColumn + 1)
      for (row in rows.values) {
        for ((column, value) in row) {
          if (column in widths.indices) widths[column] = max(widths[column], value.length.coerceAtMost(28))
        }
      }
      for (rowNumber in rows.keys.sorted()) {
        val row = rows[rowNumber] ?: continue
        val line = buildString {
          for (column in 0..maxColumn) {
            val value = row[column] ?: ""
            val width = widths[column].coerceAtLeast(3)
            val clipped = if (value.length > width) value.take(width - 1) + "…" else value
            append(clipped.padEnd(width))
            if (column < maxColumn) append("  ")
          }
        }.trimEnd()
        blocks += Block(text = line, mono = true, scale = 0.85f, spaceBeforePt = 0f)
      }
    }
    return blocks
  }

  private fun columnIndexOf(reference: String?): Int? {
    if (reference.isNullOrBlank()) return null
    var column = 0
    for (char in reference) {
      if (char.isLetter()) {
        column = column * 26 + (char.uppercaseChar() - 'A' + 1)
      } else break
    }
    return if (column > 0) column - 1 else null
  }

  /* ------------------------------------------------------------- pptx --- */

  private fun fromPptx(file: File): List<Block> {
    // Slide size from the presentation, so shapes land where they were put.
    var slideWidthEmu = 9144000.0
    var slideHeightEmu = 6858000.0
    zipEntry(file, "ppt/presentation.xml")?.let { entry ->
      val parser = parserFor(entry)
      var event = parser.eventType
      while (event != XmlPullParser.END_DOCUMENT) {
        if (event == XmlPullParser.START_TAG && parser.name == "sldSz") {
          slideWidthEmu = parser.attr("cx")?.toDoubleOrNull() ?: slideWidthEmu
          slideHeightEmu = parser.attr("cy")?.toDoubleOrNull() ?: slideHeightEmu
        }
        event = parser.next()
      }
    }

    val slideEntries = ZipFile(file).use { zip ->
      zip.entries().asSequence()
        .filter { !it.isDirectory && it.name.matches(Regex("ppt/slides/slide\\d+\\.xml")) }
        .sortedBy { it.name.removePrefix("ppt/slides/slide").removeSuffix(".xml").toIntOrNull() ?: 0 }
        .map { it.name }
        .toList()
    }
    if (slideEntries.isEmpty()) throw RenderException("“${file.name}” has no readable slides.")

    val blocks = ArrayList<Block>()
    for ((index, slideName) in slideEntries.withIndex()) {
      if (index > 0) blocks += Block(text = "", pageBreakBefore = true)
      val slideXml = zipEntry(file, slideName) ?: continue
      val parser = parserFor(slideXml)

      var xEmu: Double? = null
      var yEmu: Double? = null
      var widthEmu: Double? = null
      var paragraph = StringBuilder()
      var inShape = false
      var inText = false
      var inParagraph = false

      fun flushSlideParagraph() {
        if (!inParagraph) return
        val text = paragraph.toString().trim()
        if (text.isNotEmpty() && inText) {
          blocks += Block(
            text = text,
            xPt = xEmu?.let { (it / slideWidthEmu * 595.0).toFloat() },
            yPt = yEmu?.let { (it / slideHeightEmu * 842.0).toFloat() },
            widthPt = widthEmu?.let { (it / slideWidthEmu * 595.0).toFloat() },
            spaceBeforePt = 0f,
          )
        }
        paragraph = StringBuilder()
        inParagraph = false
      }

      var event = parser.eventType
      while (event != XmlPullParser.END_DOCUMENT) {
        when (event) {
          XmlPullParser.START_TAG -> when (parser.name) {
            "sp" -> { inShape = true; xEmu = null; yEmu = null; widthEmu = null }
            "off" -> {
              xEmu = parser.attr("x")?.toDoubleOrNull() ?: xEmu
              yEmu = parser.attr("y")?.toDoubleOrNull() ?: yEmu
            }
            "ext" -> widthEmu = parser.attr("cx")?.toDoubleOrNull() ?: widthEmu
            "txBody" -> inText = true
            "p" -> { inParagraph = true; paragraph = StringBuilder() }
            "t" -> if (inParagraph) paragraph.append(parser.nextText() ?: "")
          }
          XmlPullParser.END_TAG -> when (parser.name) {
            "p" -> flushSlideParagraph()
            "txBody" -> { flushSlideParagraph(); inText = false }
            "sp" -> { flushSlideParagraph(); inShape = false; inText = false }
          }
        }
        event = parser.next()
      }
    }
    return if (blocks.isEmpty()) listOf(Block(text = "(slide with no text)")) else blocks
  }

  /* ------------------------------------------------------------ render --- */

  private fun render(blocks: List<Block>, output: File): File {
    // Paper: A4 portrait — the same default the photo path uses. The screens
    // pass media-matched sizes for photos; documents re-flow to A4, which is
    // what a text re-flow can honestly do.
    val paperWidthPt = 595.0
    val paperHeightPt = 842.0
    val widthPx = (paperWidthPt * DPI / 72.0).toInt()
    val heightPx = (paperHeightPt * DPI / 72.0).toInt()
    val marginPx = (0.75 * DPI).toInt() // 0.75 inch at the render DPI
    val textWidthPx = widthPx - marginPx * 2

    val bodyPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.BLACK
      textSize = (BODY_PT * DPI / 72.0).toFloat()
      typeface = Typeface.SERIF
    }
    val monoPaint = TextPaint(Paint.ANTI_ALIAS_FLAG).apply {
      color = Color.BLACK
      textSize = (BODY_PT * DPI / 72.0).toFloat() * 0.85f
      typeface = Typeface.MONOSPACE
    }

    fun layoutOf(block: Block): StaticLayout {
      val paint = if (block.mono) monoPaint else bodyPaint
      val measure = TextPaint(paint).apply {
        textSize = paint.textSize * block.scale
        if (block.bold) typeface = Typeface.create(paint.typeface, Typeface.BOLD)
      }
      val widthPtValue = (block.widthPt ?: (paperWidthPt - 108.0).toFloat()).toDouble()
      val width = (widthPtValue * DPI / 72.0).toInt().coerceAtLeast(40)
      val builder = SpannableStringBuilder(block.text)
      if (block.bold && block.text !is android.text.Spanned) {
        builder.setSpan(StyleSpan(Typeface.BOLD), 0, builder.length,
          SpannableStringBuilder.SPAN_EXCLUSIVE_EXCLUSIVE)
      }
      @Suppress("DEPRECATION")
      return StaticLayout.Builder.obtain(builder, 0, builder.length, measure, width)
        .setAlignment(Layout.Alignment.ALIGN_NORMAL)
        .setLineSpacing(0f, 1.15f)
        .setIncludePad(false)
        .build()
    }

    PDDocument().use { document ->
      var page: PDPage? = null
      var canvas: Canvas? = null
      var bitmap: Bitmap? = null
      var y = marginPx

      fun startPage() {
        bitmap?.let { old ->
          savePage(document, old, paperWidthPt, paperHeightPt)
          old.recycle()
        }
        bitmap = Bitmap.createBitmap(widthPx, heightPx, Bitmap.Config.ARGB_8888).apply {
          eraseColor(Color.WHITE)
        }
        canvas = Canvas(bitmap!!)
        page = PDPage(PDRectangle(paperWidthPt.toFloat(), paperHeightPt.toFloat()))
        document.addPage(page)
        y = marginPx
      }

      startPage()
      for (block in blocks) {
        if (block.pageBreakBefore) {
          startPage()
        }
        val layout = layoutOf(block)
        val spaceBefore = (block.spaceBeforePt * DPI / 72.0).toInt()
        if (y + spaceBefore + layout.height > heightPx - marginPx && y > marginPx) {
          startPage()
        }
        y += spaceBefore
        val x = block.xPt?.let { (it * DPI / 72.0).toInt() } ?: marginPx
        val drawY = block.yPt?.let { (it * DPI / 72.0).toInt() } ?: y
        canvas?.save()
        canvas?.translate(x.toFloat(), drawY.toFloat())
        layout.draw(canvas!!)
        canvas?.restore()
        if (block.yPt == null) y += layout.height
      }
      bitmap?.let { old ->
        savePage(document, old, paperWidthPt, paperHeightPt)
        old.recycle()
      }
      document.save(output)
    }
    return output
  }

  private fun savePage(document: PDDocument, bitmap: Bitmap, widthPt: Double, heightPt: Double) {
    val jpeg = ByteArrayOutputStream()
    bitmap.compress(Bitmap.CompressFormat.JPEG, 88, jpeg)
    val image = PDImageXObject.createFromByteArray(document, jpeg.toByteArray(), "page")
    val page = document.pages[document.numberOfPages - 1]
    com.tom_roush.pdfbox.pdmodel.PDPageContentStream(document, page, true, true).use { stream ->
      stream.drawImage(image, 0f, 0f, widthPt.toFloat(), heightPt.toFloat())
    }
  }

  /* -------------------------------------------------------------- zip --- */

  private fun zipEntry(file: File, name: String): ByteArray? = try {
    ZipFile(file).use { zip ->
      val entry = zip.getEntry(name) ?: return null
      zip.getInputStream(entry).use { it.readBytes() }
    }
  } catch (_: Exception) {
    null
  }

  private fun parserFor(bytes: ByteArray): XmlPullParser =
    Xml.newPullParser().apply {
      setInput(bytes.inputStream(), Charsets.UTF_8.name())
      setFeature(XmlPullParser.FEATURE_PROCESS_NAMESPACES, true)
    }

  /** Attribute by local name — prefixes differ per part file. */
  private fun XmlPullParser.attr(local: String): String? {
    for (index in 0 until attributeCount) {
      if (getAttributeName(index) == local) return getAttributeValue(index)
    }
    return null
  }

  /** A document problem with words a person can act on. */
  class RenderException(message: String) : Exception(message)
}
