package expo.modules.printarena

import expo.modules.printarena.IppProtocol.attribute

/**
 * What a printer said it can do — parsed from Get-Printer-Attributes and
 * nothing else. Every field is optional and defensively read: firmware is
 * inconsistent, and a missing attribute must degrade to "option hidden",
 * never to a wrong claim.
 *
 * The rule the screens follow: an option is shown only when its list here is
 * non-empty (or the printer positively confirmed support). No capability is
 * ever assumed from a make or model.
 */
data class PrinterCaps(
  val uri: String,
  val makeModel: String?,
  val printerState: String?,
  val stateReasons: List<String>,
  val acceptingJobs: Boolean?,
  val formats: List<String>,
  val sides: List<String>,
  val colorModes: List<String>,
  val qualities: List<Int>,
  val media: List<String>,
  val mediaDefault: String?,
  val trays: List<Tray>,
  val mediaTypes: List<String>,
  val resolutions: List<Pair<Int, Int>>,
  val orientations: List<Int>,
  val scalings: List<String>,
  val numberUp: List<Int>,
  val copiesRange: Pair<Int, Int>?,
  val operations: List<Int>,
  val borderlessMedia: List<String>,
) {
  data class Tray(val source: String, val label: String?, val mediaTypes: List<String>)

  /** Duplex is offered only when the printer lists a two-sided mode. */
  val duplexSupported: Boolean
    get() = sides.any { it.startsWith("two-sided") }

  /** Colour modes the person can pick from (B&W appears when listed). */
  val colorModesLower: List<String>
    get() = colorModes.map { it.lowercase() }

  /**
   * Direct-IPP printing of a PDF: the printer must both speak IPP Print-Job
   * and list `application/pdf`. Anything else falls back to the Android
   * print path, which every printer behind a system print service can take.
   */
  fun supportsIppPdf(): Boolean =
    IppProtocol.OP_PRINT_JOB in operations &&
      formats.any { it.equals("application/pdf", ignoreCase = true) }

  val supportsDuplexIpp: Boolean get() = duplexSupported
  val hasTrayChoice: Boolean get() = trays.size > 1
  val hasMediaTypeChoice: Boolean get() = mediaTypes.size > 1
  val hasQualityChoice: Boolean get() = qualities.size > 1
  val hasColorChoice: Boolean get() = colorModes.size > 1
  val hasScalingChoice: Boolean get() = scalings.size > 1
  val hasNumberUp: Boolean get() = numberUp.any { it > 1 }
  val hasOrientationChoice: Boolean get() = orientations.size > 1

  /** Media names that are borderless-capable, if the printer says so. */
  val borderlessSupported: Boolean get() = borderlessMedia.isNotEmpty()

  companion object {
    /** Caps for a printer we have not queried yet — nothing is claimed. */
    fun unknown(uri: String): PrinterCaps = PrinterCaps(
      uri = uri,
      makeModel = null,
      printerState = null,
      stateReasons = emptyList(),
      acceptingJobs = null,
      formats = emptyList(),
      sides = emptyList(),
      colorModes = emptyList(),
      qualities = emptyList(),
      media = emptyList(),
      mediaDefault = null,
      trays = emptyList(),
      mediaTypes = emptyList(),
      resolutions = emptyList(),
      orientations = emptyList(),
      scalings = emptyList(),
      numberUp = emptyList(),
      copiesRange = null,
      operations = emptyList(),
      borderlessMedia = emptyList(),
    )

    /** Parse a Get-Printer-Attributes response. Never throws on odd input. */
    fun from(uri: String, message: IppProtocol.Message): PrinterCaps {
      fun texts(name: String): List<String> =
        message.attribute(name)?.texts() ?: emptyList()

      fun numbers(name: String): List<Int> =
        message.attribute(name)?.numbers()?.map { it.toInt() } ?: emptyList()

      val media = texts("media-supported")
      val mediaColDatabase = message.attribute("media-col-database")?.values
        ?.filterIsInstance<IppProtocol.Value.Collection>() ?: emptyList()

      val trays = ArrayList<Tray>()
      val mediaTypes = LinkedHashSet<String>()
      val borderless = ArrayList<String>()
      for (collection in mediaColDatabase) {
        val sources = collection.member("media-source")?.texts() ?: emptyList()
        val types = collection.member("media-type")?.texts() ?: emptyList()
        val labels = collection.member("media-source")?.values
          ?.filterIsInstance<IppProtocol.Value.Collection>()
          ?.mapNotNull { it.member("media-label")?.text() } ?: emptyList()
        mediaTypes += types
        if (sources.isNotEmpty()) {
          trays += Tray(sources.first(), labels.firstOrNull(), types)
        }
        // Some printers put a borderless flag inside the media-col entry.
        if (collection.member("borderless")?.bool() == true) {
          types.firstOrNull()?.let { borderless += it }
        }
      }

      val state = message.attribute("printer-state")?.number()?.toInt()
      val caps = PrinterCaps(
        uri = uri,
        makeModel = message.attribute("printer-make-and-model")?.text(),
        printerState = when (state) {
          3 -> "idle"
          4 -> "printing"
          5 -> "stopped"
          else -> null
        },
        stateReasons = texts("printer-state-reasons"),
        acceptingJobs = message.attribute("printer-is-accepting-jobs")?.bool(),
        formats = texts("document-format-supported").map { it.lowercase() },
        sides = texts("sides-supported"),
        colorModes = texts("print-color-mode-supported"),
        qualities = numbers("print-quality-supported"),
        media = media,
        mediaDefault = message.attribute("media-default")?.text(),
        trays = trays,
        mediaTypes = mediaTypes.toList(),
        resolutions = (message.attribute("printer-resolution-supported")?.values
          ?.filterIsInstance<IppProtocol.Value.Resolution>() ?: emptyList())
          .map { it.x to it.y },
        orientations = numbers("orientation-requested-supported"),
        scalings = texts("print-scaling-supported"),
        numberUp = numbers("number-up-supported"),
        copiesRange = message.attribute("copies-supported")?.values
          ?.filterIsInstance<IppProtocol.Value.Range>()
          ?.firstOrNull()?.let { it.low to it.high },
        operations = message.attribute("operations-supported")?.numbers()
          ?.map { it.toInt() } ?: emptyList(),
        borderlessMedia = (borderless + media.filter {
          it.contains("borderless", ignoreCase = true)
        }).distinct(),
      )
      return caps
    }
  }
}
