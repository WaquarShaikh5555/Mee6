package expo.modules.printarena

import expo.modules.printarena.IppProtocol.attribute
import expo.modules.printarena.IppProtocol.jobGroups

import java.io.File
import java.io.FileInputStream
import java.io.OutputStream

/**
 * Job template options as the screens build them. Every field is optional;
 * absent means "do not send this attribute" — the printer's own default
 * stands, and nothing is claimed on its behalf.
 */
data class PrintOptions(
  val copies: Int? = null,
  val collate: Boolean? = null,
  val sides: String? = null,            // one-sided | two-sided-long-edge | two-sided-short-edge
  val colorMode: String? = null,        // auto | color | monochrome
  val quality: Int? = null,             // 3 draft | 4 normal | 5 high
  val media: String? = null,            // media keyword, e.g. iso_a4_210x297mm
  val tray: String? = null,             // media-source keyword
  val mediaType: String? = null,        // media-type keyword
  val orientation: Int? = null,         // 3 portrait | 4 landscape | 5 reverse-landscape | 6 reverse-portrait
  val numberUp: Int? = null,            // 1 | 2 | 4 | 6 | 8 …
  val scaling: String? = null,          // auto | fit | fill | none
  val printerResolution: Pair<Int, Int>? = null,
  val jobName: String? = null,
) {
  companion object {
    @Suppress("UNCHECKED_CAST")
    fun from(map: Map<String, Any?>): PrintOptions = PrintOptions(
      copies = (map["copies"] as? Number)?.toInt(),
      collate = map["collate"] as? Boolean,
      sides = map["sides"] as? String,
      colorMode = map["colorMode"] as? String,
      quality = (map["quality"] as? Number)?.toInt(),
      media = map["media"] as? String,
      tray = map["tray"] as? String,
      mediaType = map["mediaType"] as? String,
      orientation = (map["orientation"] as? Number)?.toInt(),
      numberUp = (map["numberUp"] as? Number)?.toInt(),
      scaling = map["scaling"] as? String,
      printerResolution = (map["resolutionX"] as? Number)?.let { x ->
        (map["resolutionY"] as? Number)?.let { x.toInt() to it.toInt() }
      },
      jobName = map["jobName"] as? String,
    )
  }
}

/**
 * IPP jobs: submit with Print-Job (streamed, so a 300 MB photo PDF never
 * becomes a 300 MB byte array), watch with Get-Job-Attributes, stop with
 * Cancel-Job.
 *
 * Success reporting is deliberately split in two: `submit` means the printer
 * ACCEPTED the job (a job-id), and only a later `completed` state means the
 * printer says it finished. The screens word it that way — never "printed"
 * for an accepted job alone.
 */
object IppJob {

  const val STATE_QUEUED = "queued"
  const val STATE_PRINTING = "printing"
  const val STATE_PAUSED = "paused"
  const val STATE_FINISHED = "finished"
  const val STATE_FAILED = "failed"
  const val STATE_CANCELED = "canceled"

  data class Submission(val jobId: Int, val acceptedMessage: String)

  data class JobStatus(
    val state: String,
    val rawState: Int?,
    val reasons: List<String>,
    val sheetsCompleted: Int?,
    val message: String,
  ) {
    val terminal: Boolean
      get() = state == STATE_FINISHED || state == STATE_FAILED || state == STATE_CANCELED
  }

  /**
   * Job-template attributes for this options set, filtered by capabilities.
   *
   * The rule: a setting is sent only when the printer declared it. Unqueried
   * caps (`null`) allow everything — the caller that skipped the query is
   * opting into a plain submission. A printer that stayed silent about an
   * option gets no attribute for it; its default stands, and the option is
   * hidden on the screen.
   */
  fun jobAttributes(options: PrintOptions, caps: PrinterCaps?): List<IppProtocol.Attribute> {
    val known = caps

    fun allows(list: List<String>, choice: String): Boolean =
      known == null || (list.isNotEmpty() && choice in list)

    fun allowsInt(list: List<Int>, choice: Int): Boolean =
      known == null || (list.isNotEmpty() && choice in list)

    val attrs = ArrayList<IppProtocol.Attribute>()
    val name = options.jobName?.takeIf { it.isNotBlank() } ?: "Shaikh's print"
    attrs += IppProtocol.Attribute("job-name", listOf(IppProtocol.Value.Str(IppProtocol.TAG_NAME_WITHOUT_LANGUAGE, name)))

    options.copies?.takeIf { it > 1 }?.let { copies ->
      val max = known?.copiesRange?.second ?: Int.MAX_VALUE
      attrs += IppProtocol.Attribute(
        "copies",
        listOf(IppProtocol.Value.Num(IppProtocol.TAG_INTEGER, minOf(copies, max).toLong())),
      )
      if (options.collate == true) {
        attrs += IppProtocol.Attribute("collate", listOf(IppProtocol.Value.Flag(true)))
      }
    }
    options.sides?.takeIf { allows(known?.sides ?: emptyList(), it) }?.let { sides ->
      attrs += IppProtocol.Attribute("sides", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, sides)))
    }
    options.colorMode?.takeIf { allows(known?.colorModesLower ?: emptyList(), it.lowercase()) }?.let { mode ->
      attrs += IppProtocol.Attribute("print-color-mode", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, mode)))
    }
    options.quality?.takeIf { allowsInt(known?.qualities ?: emptyList(), it) }?.let { quality ->
      attrs += IppProtocol.Attribute("print-quality", listOf(IppProtocol.Value.Num(IppProtocol.TAG_ENUM, quality.toLong())))
    }
    options.media?.takeIf { allows(known?.media ?: emptyList(), it) }?.let { media ->
      val tray = options.tray?.takeIf { t -> allows(known?.trays?.map { it.source } ?: emptyList(), t) }
      val type = options.mediaType?.takeIf { t -> allows(known?.mediaTypes ?: emptyList(), t) }
      if (tray == null && type == null) {
        attrs += IppProtocol.Attribute("media", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, media)))
      } else {
        val members = ArrayList<IppProtocol.Attribute>()
        tray?.let { members += IppProtocol.Attribute("media-source", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, it))) }
        type?.let { members += IppProtocol.Attribute("media-type", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, it))) }
        attrs += IppProtocol.Attribute("media-col", listOf(IppProtocol.Value.Collection(members)))
      }
    }
    options.orientation?.takeIf { allowsInt(known?.orientations ?: emptyList(), it) }?.let { orientation ->
      attrs += IppProtocol.Attribute(
        "orientation-requested",
        listOf(IppProtocol.Value.Num(IppProtocol.TAG_ENUM, orientation.toLong())),
      )
    }
    options.numberUp?.takeIf { it > 1 && allowsInt(known?.numberUp ?: emptyList(), it) }?.let { numberUp ->
      attrs += IppProtocol.Attribute("number-up", listOf(IppProtocol.Value.Num(IppProtocol.TAG_INTEGER, numberUp.toLong())))
    }
    options.scaling?.takeIf { allows(known?.scalings ?: emptyList(), it) }?.let { scaling ->
      attrs += IppProtocol.Attribute("print-scaling", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, scaling)))
    }
    options.printerResolution?.let { (x, y) ->
      if (known == null || known.resolutions.isEmpty() || known.resolutions.contains(x to y)) {
        attrs += IppProtocol.Attribute("printer-resolution", listOf(IppProtocol.Value.Resolution(x, y, 3)))
      }
    }
    return attrs
  }

  private fun operationAttributes(uri: String): List<IppProtocol.Attribute> = listOf(
    IppProtocol.Attribute("attributes-charset", listOf(IppProtocol.Value.Str(IppProtocol.TAG_CHARSET, "utf-8"))),
    IppProtocol.Attribute("attributes-natural-language", listOf(IppProtocol.Value.Str(IppProtocol.TAG_NATURAL_LANGUAGE, "en"))),
    IppProtocol.Attribute("printer-uri", listOf(IppProtocol.Value.Str(IppProtocol.TAG_URI, uri))),
    IppProtocol.Attribute("requesting-user-name", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, "Shaikhs"))),
  )

  /**
   * Stream a PDF to the printer as one Print-Job request. On a rejection of
   * job-template values (0x040F/0x0413) it retries with progressively less:
   * attributes we know are safe, then nothing but the document — a printer
   * that refuses a nicety must still get the pages, and the message says
   * which settings were dropped.
   */
  fun submitPdf(
    client: IppClient,
    requestId: Int,
    document: File,
    options: PrintOptions,
    caps: PrinterCaps?,
  ): Submission {
    if (!document.exists() || document.length() == 0L) {
      throw IppClientException("There is no document to print — the file is missing or empty.")
    }
    val full = operationAttributes(client.uriString()) + jobAttributes(options, caps)
    val minimal = operationAttributes(client.uriString()) + jobAttributes(options.copy(copies = null, collate = null), null)
      .filter { it.name == "job-name" }

    var droppedNote: String? = null
    var lastError: Exception? = null

    for ((attrs, dropped) in listOf(
      full to "",
      minimal to "The printer refused some settings, so they were dropped.",
    )) {
      try {
        val message = submitStreaming(client, requestId, attrs, document)
        val jobId = message.attribute("job-id")?.number()?.toInt()
          ?: message.jobGroups().firstNotNullOfOrNull { group ->
            group.firstOrNull { it.name == "job-id" }?.number()?.toInt()
          }
          ?: throw IppClientException("The printer accepted the job but did not say what it called it.")
        val status = IppProtocol.statusText(message.code)
        return Submission(
          jobId = jobId,
          acceptedMessage = (if (dropped.isEmpty()) status else "$status $dropped").trim(),
        )
      } catch (error: IppProtocolException) {
        throw error
      } catch (error: IppClientException) {
        val message = error.message ?: ""
        val retriable = message.contains("0x40f") || message.contains("0x413") ||
          message.contains("does not accept") || message.contains("conflict")
        if (!retriable) throw error
        lastError = error
        droppedNote = dropped
      }
    }
    throw IppClientException(
      (droppedNote ?: "The printer refused the job.") + " " + (lastError?.message ?: ""),
    )
  }

  private fun submitStreaming(
    client: IppClient,
    requestId: Int,
    attrs: List<IppProtocol.Attribute>,
    document: File,
  ): IppProtocol.Message {
    val head = IppProtocol.request(IppProtocol.OP_PRINT_JOB, requestId, attrs, emptyList(), null)
    val message = client.exchangeStreaming(head, document)
    if (!IppProtocol.isSuccess(message.code)) {
      throw IppClientException(IppProtocol.statusText(message.code))
    }
    return message
  }

  /** One poll of a job's state. */
  fun status(client: IppClient, requestId: Int, jobId: Int): JobStatus {
    val attrs = operationAttributes(client.uriString()) + listOf(
      IppProtocol.Attribute("job-id", listOf(IppProtocol.Value.Num(IppProtocol.TAG_INTEGER, jobId.toLong()))),
      IppProtocol.Attribute(
        "requested-attributes",
        listOf(
          IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, "job-state"),
          IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, "job-state-reasons"),
          IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, "job-media-sheets-completed"),
        ),
      ),
    )
    val message = client.exchange(IppProtocol.request(IppProtocol.OP_GET_JOB_ATTRIBUTES, requestId, attrs))
    if (!IppProtocol.isSuccess(message.code)) {
      throw IppClientException(IppProtocol.statusText(message.code))
    }
    val raw = message.attribute("job-state")?.number()?.toInt()
    val reasons = message.attribute("job-state-reasons")?.texts() ?: emptyList()
    val sheets = message.attribute("job-media-sheets-completed")?.number()?.toInt()
    return JobStatus(
      state = when (raw) {
        3, 4 -> STATE_QUEUED
        5 -> STATE_PRINTING
        6, 7 -> STATE_PAUSED
        8 -> STATE_CANCELED
        9 -> STATE_FAILED
        10 -> STATE_FINISHED
        null -> STATE_QUEUED
        else -> STATE_QUEUED
      },
      rawState = raw,
      reasons = reasons,
      sheetsCompleted = sheets,
      message = when (raw) {
        3, 4 -> "Waiting at the printer."
        5 -> if (sheets != null) "Printing — $sheets sheet(s) done." else "Printing."
        6, 7 -> "Paused at the printer" + (reasons.firstOrNull()?.let { " — $it" } ?: "") + "."
        8 -> "Canceled."
        9 -> "The printer reported a failure" + (reasons.firstOrNull()?.let { " — $it" } ?: "") + "."
        10 -> "The printer reports the job finished."
        else -> "The printer reported state $raw."
      },
    )
  }

  /** Stop a job the printer still holds. */
  fun cancel(client: IppClient, requestId: Int, jobId: Int) {
    val attrs = operationAttributes(client.uriString()) + listOf(
      IppProtocol.Attribute("job-id", listOf(IppProtocol.Value.Num(IppProtocol.TAG_INTEGER, jobId.toLong()))),
    )
    val message = client.exchange(IppProtocol.request(IppProtocol.OP_CANCEL_JOB, requestId, attrs))
    if (!IppProtocol.isSuccess(message.code) && message.code != 0x0406) {
      // 0x0406 (not found) means it already ended — that is a win, not a loss.
      throw IppClientException(IppProtocol.statusText(message.code))
    }
  }
}
