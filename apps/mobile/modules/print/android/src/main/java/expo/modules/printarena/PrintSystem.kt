package expo.modules.printarena

import android.app.Activity
import android.content.Context
import android.print.PageRange
import android.print.PrintAttributes
import android.print.PrintDocumentAdapter
import android.print.PrintDocumentInfo
import android.print.PrintJob
import android.print.PrintJobInfo
import android.print.PrintManager
import android.os.Bundle
import android.os.CancellationSignal
import android.os.ParcelFileDescriptor
import com.tom_roush.pdfbox.io.MemoryUsageSetting
import com.tom_roush.pdfbox.pdmodel.PDDocument
import java.io.File

/**
 * The Android print path: the system print dialog, which is how every
 * printer behind a print service (Mopria, vendor services) is reached, and
 * the fallback whenever a printer cannot take a PDF over IPP directly.
 *
 * [RangeAdapter] honours the page ranges the person picks — inside the
 * dialog or on our screens — by subsetting the document before it is handed
 * to the print service. The pdf module's older adapter copied the whole file
 * and claimed ALL_PAGES; this one does not, because "pages 3-4" must mean
 * pages 3 and 4.
 */
object PrintSystem {

  /** Same scratch-file story as the pdf engine — see [load]. */
  var scratchDir: File? = null

  private fun load(file: File): PDDocument {
    val memory = MemoryUsageSetting.setupMixed(48L * 1024 * 1024)
    scratchDir?.let { memory.setTempDir(it) }
    return PDDocument.load(file, memory)
  }

  /**
   * Open the system print dialog for [file]. Returns after the dialog is
   * shown; the job itself is owned by the print service from then on — the
   * Jobs screen reads it back through [systemJobs], never by assuming.
   */
  fun submit(activity: Activity, file: File, jobName: String, options: PrintOptions) {
    val manager = activity.getSystemService(Context.PRINT_SERVICE) as PrintManager
    manager.print(
      jobName.ifBlank { file.name },
      RangeAdapter(file),
      initialAttributes(options),
    )
  }

  /**
   * Seed the dialog with the options our screens collected. The person can
   * still change everything inside the dialog — these are starting points,
   * not overrides.
   */
  private fun initialAttributes(options: PrintOptions): PrintAttributes? {
    val builder = PrintAttributes.Builder()
    var any = false
    options.orientation?.let { orientation ->
      // The dialog's own orientation control reads from the media size; seed
      // it with the orientation the screens chose (MediaSize carries it as a
      // rotated pair — asLandscape/asPortrait are the API's own names).
      builder.setMediaSize(PrintAttributes.MediaSize.ISO_A4.asLandscape().let {
        if (orientation == 4 || orientation == 5) it else it.asPortrait()
      })
      any = true
    }
    options.sides?.let { sides ->
      val mode = when (sides) {
        "two-sided-long-edge" -> PrintAttributes.DUPLEX_MODE_LONG_EDGE
        "two-sided-short-edge" -> PrintAttributes.DUPLEX_MODE_SHORT_EDGE
        else -> PrintAttributes.DUPLEX_MODE_NONE
      }
      builder.setDuplexMode(mode)
      any = true
    }
    options.colorMode?.let { mode ->
      builder.setColorMode(
        if (mode.equals("monochrome", true)) PrintAttributes.COLOR_MODE_MONOCHROME
        else PrintAttributes.COLOR_MODE_COLOR,
      )
      any = true
    }
    options.printerResolution?.let { (x, y) ->
      builder.setResolution(PrintAttributes.Resolution("printarena", "$x x $y", x, y))
      any = true
    }
    // Common paper sizes only — an unknown media keyword is left to the
    // printer's default rather than guessed into the wrong paper.
    options.media?.let { media ->
      val base = when {
        media.contains("a4", true) -> PrintAttributes.MediaSize.ISO_A4
        media.contains("a5", true) -> PrintAttributes.MediaSize.ISO_A5
        media.contains("a3", true) -> PrintAttributes.MediaSize.ISO_A3
        media.contains("letter", true) -> PrintAttributes.MediaSize.NA_LETTER
        media.contains("legal", true) -> PrintAttributes.MediaSize.NA_LEGAL
        media.contains("photo", true) || media.contains("4x6", true) ->
          PrintAttributes.MediaSize.NA_INDEX_4X6
        else -> null
      }
      if (base != null) {
        val oriented = if (options.orientation == 4 || options.orientation == 5) {
          base.asLandscape()
        } else {
          base.asPortrait()
        }
        builder.setMediaSize(oriented)
        any = true
      }
    }
    if (options.orientation == null && options.media == null) {
      // Nothing to seed; leave the dialog on its own defaults.
    } else if (options.media == null) {
      any = any // media seeded above already covers orientation
    }
    return if (any) builder.build() else null
  }

  /** This app's print jobs as the system sees them — states only, no progress. */
  fun systemJobs(activity: Activity): List<SystemJob> {
    val manager = activity.getSystemService(Context.PRINT_SERVICE) as PrintManager
    return try {
      manager.printJobs.map { job -> SystemJob.from(job) }
    } catch (_: Exception) {
      emptyList()
    }
  }

  data class SystemJob(
    val id: String,
    val name: String,
    val state: String,
    val message: String,
    val createdAt: Long,
    val printer: String?,
  ) {
    companion object {
      fun from(job: PrintJob): SystemJob {
        val info: PrintJobInfo = job.info
        val (state, message) = when (info.state) {
          PrintJobInfo.STATE_CREATED -> "queued" to "Waiting to be sent."
          PrintJobInfo.STATE_QUEUED -> "queued" to "Queued."
          PrintJobInfo.STATE_STARTED -> "printing" to "Printing."
          PrintJobInfo.STATE_BLOCKED -> "paused" to "Blocked at the printer."
          PrintJobInfo.STATE_COMPLETED ->
            "finished" to "The print service reports the job finished."
          PrintJobInfo.STATE_FAILED -> "failed" to "The print service reports a failure."
          PrintJobInfo.STATE_CANCELED -> "canceled" to "Canceled."
          else -> "queued" to "Unknown state."
        }
        return SystemJob(
          id = job.id.toString(),
          name = info.label ?: "Print job",
          state = state,
          message = message,
          createdAt = info.creationTime,
          printer = info.printerId?.localId,
        )
      }
    }
  }

  /**
   * Writes only the requested pages. `pages` arrives from the print service
   * (0-based, inclusive); null or ALL_PAGES copies the file untouched.
   */
  private class RangeAdapter(private val file: File) : PrintDocumentAdapter() {

    private var pageCount: Int? = null

    override fun onLayout(
      oldAttributes: PrintAttributes?,
      newAttributes: PrintAttributes?,
      cancellationSignal: CancellationSignal?,
      callback: LayoutResultCallback?,
      extras: Bundle?,
    ) {
      if (cancellationSignal?.isCanceled == true) {
        callback?.onLayoutCancelled()
        return
      }
      try {
        val count = pageCount ?: load(file).use { it.numberOfPages }.also { pageCount = it }
        callback?.onLayoutFinished(
          PrintDocumentInfo.Builder(file.name)
            .setContentType(PrintDocumentInfo.CONTENT_TYPE_DOCUMENT)
            .setPageCount(count)
            .build(),
          true,
        )
      } catch (error: Exception) {
        callback?.onLayoutFailed(error.message ?: "The document could not be laid out.")
      }
    }

    override fun onWrite(
      pages: Array<out PageRange>?,
      destination: ParcelFileDescriptor?,
      cancellationSignal: CancellationSignal?,
      callback: WriteResultCallback?,
    ) {
      try {
        if (cancellationSignal?.isCanceled == true) {
          callback?.onWriteCancelled()
          return
        }
        if (destination == null) {
          callback?.onWriteFailed("The print system gave no destination.")
          return
        }

        val whole = pages == null || pages.isEmpty() || pages.all { it == PageRange.ALL_PAGES }

        ParcelFileDescriptor.AutoCloseOutputStream(destination).use { output ->
          if (whole) {
            file.inputStream().use { it.copyTo(output, 64 * 1024) }
          } else {
            val wanted = HashSet<Int>()
            for (range in pages) {
              for (index in range.start..range.end) wanted += index
            }
            val subset = File.createTempFile("print-subset-", ".pdf", file.parentFile)
            try {
              load(file).use { document ->
                for (index in document.numberOfPages - 1 downTo 0) {
                  if (index !in wanted) document.removePage(index)
                }
                document.save(subset)
              }
              subset.inputStream().use { it.copyTo(output, 64 * 1024) }
            } finally {
              subset.delete()
            }
          }
        }
        callback?.onWriteFinished(pages ?: arrayOf(PageRange.ALL_PAGES))
      } catch (error: Exception) {
        callback?.onWriteFailed(error.message ?: "The pages could not be written.")
      }
    }
  }
}
