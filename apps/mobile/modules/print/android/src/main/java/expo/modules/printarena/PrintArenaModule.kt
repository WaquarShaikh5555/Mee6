package expo.modules.printarena

import android.app.Activity
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Bundle
import com.tom_roush.pdfbox.pdmodel.PDDocument
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import java.io.File
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.Executors
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicBoolean

/**
 * The bridge between the print screens and everything native: discovery,
 * capabilities, jobs, incoming shares. The screens talk to this and to
 * `src/print/engine.ts`; the protocol and rendering code beside this file
 * knows nothing about React Native.
 *
 * Failures cross as rejected promises with the same words the native code
 * produced — a printer's refusal is shown, never translated into a generic
 * "something went wrong".
 */
class PrintArenaModule : Module() {

  private val context: Context
    get() = appContext.reactContext?.applicationContext
      ?: throw IllegalStateException("Print Arena needs a running app context")

  private val activity: Activity?
    get() = appContext.currentActivity

  private val watchExecutor = Executors.newCachedThreadPool { runnable ->
    Thread(runnable, "printarena-watch").apply { isDaemon = true }
  }
  private val watching = ConcurrentHashMap<String, AtomicBoolean>()

  private val store: PrintJobsStore by lazy { PrintJobsStore(context) }

  override fun definition() = ModuleDefinition {
    Name("PrintArena")

    Events("onIncomingShare", "onJobState")

    OnCreate {
      appContext.reactContext?.applicationContext?.let { ctx ->
        PrintSystem.scratchDir = File(ctx.cacheDir, "printarena-scratch").apply { mkdirs() }
        // Anything left from a previous session older than a day is not
        // worth keeping — the queue itself is drained by the screens.
        val incoming = File(ctx.cacheDir, "printarena-incoming")
        incoming.listFiles()?.forEach { file ->
          if (System.currentTimeMillis() - file.lastModified() > 24L * 60 * 60 * 1000) file.delete()
        }
      }
    }

    // A share arriving while the app is already open (singleTask relaunch).
    OnNewIntent { intent ->
      val count = ShareReceiver.intake(context, intent)
      if (count > 0) sendEvent("onIncomingShare", mapOf("count" to count))
    }

    /* ------------------------------------------------------------ shares --- */

    /**
     * Drain queued shares (files, text, or visible import errors).
     *
     * Before draining, whatever share intent launched (or relaunched) the
     * activity is queued first — a cold-start share reaches the Activity but
     * not React Native, so this call is where it is finally read.
     */
    AsyncFunction("takeSharedFiles") { ->
      activity?.intent?.let { intent -> ShareReceiver.intake(context, intent) }
      ShareReceiver.take(context).map { entry ->
        mapOf(
          "id" to entry.id,
          "kind" to entry.kind,
          "path" to entry.path,
          "name" to entry.name,
          "mime" to entry.mime,
          "size" to entry.size,
          "text" to entry.text,
          "reason" to entry.reason,
          "message" to entry.message,
        )
      }
    }

    /** The screens call this once the queue has been shown or discarded. */
    AsyncFunction("dismissSharedFiles") { ->
      ShareReceiver.clear(context)
      Unit
    }

    /* --------------------------------------------------------- discovery --- */

    /**
     * Browse `_ipp._tcp` / `_ipps._tcp` for [windowMs] and return every
     * distinct printer found. Blocks on a background queue; callbacks from
     * NsdManager arrive on the main thread and release the latch.
     */
    AsyncFunction("discoverPrinters") { windowMs: Int ->
      val latch = java.util.concurrent.CountDownLatch(1)
      val results = ArrayList<PrinterRef>()
      val failure = arrayOfNulls<String>(1)
      val discovery = PrinterDiscovery(context)
      discovery.start(
        windowMs = windowMs.coerceIn(2_000, 15_000).toLong(),
        onFound = { ref -> synchronized(results) { results.add(ref) } },
        onDone = { list ->
          synchronized(results) { results.clear(); results.addAll(list) }
          latch.countDown()
        },
        onError = { message -> failure[0] = message; latch.countDown() },
      )
      val finished = latch.await((windowMs + 4_000).toLong(), TimeUnit.MILLISECONDS)
      discovery.stop()
      if (!finished && failure[0] == null) {
        // Window elapsed without a clean stop — report what we have.
        synchronized(results) { return@AsyncFunction results.map { it.toMap() } }
      }
      failure[0]?.let { message -> throw Exception(message) }
      synchronized(results) { results.map { it.toMap() } }
    }

    /** Get-Printer-Attributes for one printer — the source of every option. */
    AsyncFunction("queryCapabilities") { uri: String ->
      val (host, port, path) = IppClient.parseUri(uri)
      val client = IppClient(host, port, path, IppClient.isTls(uri))
      val message = client.printerAttributes(nextRequestId())
      if (!IppProtocol.isSuccess(message.code)) {
        throw Exception(IppProtocol.statusText(message.code))
      }
      PrinterCaps.from(client.uriString(), message).toMap()
    }

    /**
     * Add a printer by hand and prove it answers before remembering it.
     * A printer that cannot be reached is not saved — silently keeping a
     * dead address would only produce failures later.
     */
    AsyncFunction("addManualPrinter") { uri: String, name: String? ->
      val ref = PrinterRef.fromUri(uri, name, PrinterRef.SOURCE_MANUAL)
      val (host, port, path) = IppClient.parseUri(ref.uri)
      val client = IppClient(host, port, path, ref.tls)
      val message = client.printerAttributes(nextRequestId())
      if (!IppProtocol.isSuccess(message.code)) {
        throw Exception(IppProtocol.statusText(message.code))
      }
      val caps = PrinterCaps.from(client.uriString(), message)
      store.savePrinter(ref, caps.makeModel)
      store.markUsed(ref.uri)
      ref.toMap() + mapOf("caps" to caps.toMap())
    }

    AsyncFunction("getSavedPrinters") { ->
      store.savedPrinters().map { it.toMap() }
    }

    AsyncFunction("removeSavedPrinter") { uri: String ->
      store.removePrinter(uri)
      Unit
    }

    AsyncFunction("setDefaultPrinter") { uri: String? ->
      store.setDefault(uri)
      Unit
    }

    AsyncFunction("getDefaultPrinter") { ->
      store.defaultUri()
    }

    /* -------------------------------------------------------------- jobs --- */

    /**
     * The whole submission flow: render when the source is not a PDF, subset
     * to the chosen pages, then either stream it to the printer over IPP or
     * hand it to the system print dialog. The return value says which path
     * was taken and why — never "printed".
     */
    AsyncFunction("submitPrint") { request: Map<String, Any?> ->
      val mode = request["mode"] as? String ?: "pdf"
      val sourcePaths = ((request["sourcePaths"] as? List<*>)?.filterIsInstance<String>() ?: emptyList())
        .ifEmpty { (request["sourcePath"] as? String)?.let { listOf(it) }.orEmpty() }
      if (sourcePaths.isEmpty()) throw Exception("There is nothing to print.")
      val sourceMime = request["sourceMime"] as? String
      val sourceName = request["sourceName"] as? String
      val sourceText = request["sourceText"] as? String
      val destination = request["destination"] as? String ?: "auto"
      val ippUri = request["ippUri"] as? String
      val pageRange = request["pageRange"] as? String
      val watch = request["watch"] as? Boolean ?: true
      val options = PrintOptions.from(
        (request["options"] as? Map<*, *>)
          ?.entries
          ?.filter { it.key is String }
          ?.associate { (it.key as String) to it.value }
          ?: emptyMap(),
      )

      // 1. Get a PDF in the cache.
      val document: File = when (mode) {
        "photo" -> {
          val photo = (request["photo"] as? Map<*, *>)
            ?.entries
            ?.filter { it.key is String }
            ?.associate { (it.key as String) to it.value }
            ?: emptyMap()
          val paths = sourcePaths.map { materialize(it) }
          val media = photo["media"] as? String
          val paper = RenderPhoto.paperPoints(media) ?: (595.0 to 842.0)
          val output = cacheFile("photos")
          RenderPhoto.toPdf(
            context,
            paths.map { it.absolutePath },
            RenderPhoto.Options(
              paperWidthPts = paper.first,
              paperHeightPts = paper.second,
              perSheet = (photo["perSheet"] as? Number)?.toInt() ?: 1,
              mode = photo["placement"] as? String ?: "fit",
              borderPts = (photo["border"] as? Number)?.toDouble() ?: 0.0,
              monochrome = photo["mono"] as? Boolean ?: false,
              jpegQuality = (photo["quality"] as? Number)?.toInt() ?: 85,
            ),
            output,
          )
        }
        "doc" -> {
          val mime = sourceMime ?: "application/octet-stream"
          if (sourcePaths.isEmpty()) {
            // A text share has no file — give the renderer one.
            val text = sourceText
              ?: throw Exception("There is nothing to print.")
            val txt = cacheFile("text").let { File(it.absolutePath.removeSuffix(".pdf") + ".txt") }
            txt.writeText(text)
            RenderDoc.toPdf(context, txt.absolutePath, "text/plain", cacheFile("doc"))
          } else {
            val path = sourcePaths.first()
            RenderDoc.toPdf(context, materialize(path).absolutePath, mime, cacheFile("doc"))
          }
        }
        else -> materialize(sourcePaths.first())
      }

      // 2. Subset to the chosen pages (both paths print exactly these pages;
      //    the system dialog can still narrow further inside the adapter).
      val printable = pageRange?.takeIf { it.isNotBlank() }?.let { range ->
        subset(document, range)
      } ?: document

      // 3a. Direct IPP when the printer can take a PDF itself.
      val wantsIpp = destination == "ipp" || (destination == "auto" && ippUri != null)
      var caps: PrinterCaps? = null
      if (wantsIpp && ippUri != null) {
        val (host, port, path) = IppClient.parseUri(ippUri)
        val client = IppClient(host, port, path, IppClient.isTls(ippUri))
        val message = client.printerAttributes(nextRequestId())
        if (!IppProtocol.isSuccess(message.code)) {
          if (destination == "ipp") throw Exception(IppProtocol.statusText(message.code))
        } else {
          caps = PrinterCaps.from(client.uriString(), message)
        }
        if (caps != null && caps.supportsIppPdf()) {
          val submission = IppJob.submitPdf(client, nextRequestId(), printable, options, caps)
          store.markUsed(client.uriString())
          val printerName = caps.makeModel ?: client.uriString()
          store.recordJob(
            PrintJobsStore.JobLogEntry(
              id = "${client.uriString()}#${submission.jobId}",
              jobId = submission.jobId,
              uri = client.uriString(),
              printerName = printerName,
              jobName = options.jobName ?: "Shaikh's print",
              state = IppJob.STATE_QUEUED,
              message = submission.acceptedMessage,
              updatedAt = System.currentTimeMillis(),
            ),
          )
          if (watch) startWatch(client.uriString(), submission.jobId, printerName)
          return@AsyncFunction mapOf(
            "mode" to "ipp",
            "jobId" to submission.jobId,
            "printer" to printerName,
            "message" to ("Sent to the printer — ${submission.acceptedMessage} " +
              "This means the printer accepted the job, not that it has printed yet."),
          )
        }
        if (destination == "ipp") {
          throw Exception(
            "This printer cannot accept PDFs over its printing protocol" +
              (caps?.let { " (it lists: ${it.formats.joinToString().ifBlank { "no document formats" }})" } ?: "") +
              ". Use the system print dialog instead.",
          )
        }
      }

      // 3b. The system path — every printer behind a print service takes it.
      val current = activity
        ?: throw Exception("Printing needs the app to be open — tap Print again from the app.")
      if (printable.length() == 0L) throw Exception("The document to print is empty.")
      PrintSystem.submit(current, printable, options.jobName ?: sourceName ?: "Shaikh's print", options)
      ippUri?.let { store.markUsed(it) }
      val why = when {
        wantsIpp && ippUri != null && caps == null ->
          "The printer was not reachable directly, so the system dialog is being used instead."
        wantsIpp && ippUri != null ->
          "This printer takes jobs through the system print service rather than directly."
        else -> ""
      }
      return@AsyncFunction mapOf(
        "mode" to "system",
        "jobId" to null,
        "printer" to null,
        "message" to ("The system print dialog is open — choose the printer there. $why").trim(),
      )
    }

    /** Poll one IPP job until it reaches a final state (or we give up honestly). */
    AsyncFunction("startWatchingJob") { uri: String, jobId: Int ->
      startWatch(uri, jobId, store.jobLog().firstOrNull { it.id == "$uri#$jobId" }?.printerName)
      Unit
    }

    AsyncFunction("stopWatchingJob") { uri: String, jobId: Int ->
      watching.remove("$uri#$jobId")?.set(false)
      Unit
    }

    AsyncFunction("cancelJob") { uri: String, jobId: Int ->
      val (host, port, path) = IppClient.parseUri(uri)
      val client = IppClient(host, port, path, IppClient.isTls(uri))
      IppJob.cancel(client, nextRequestId(), jobId)
      store.recordJob(
        PrintJobsStore.JobLogEntry(
          id = "$uri#$jobId",
          jobId = jobId,
          uri = uri,
          printerName = store.jobLog().firstOrNull { it.id == "$uri#$jobId" }?.printerName,
          jobName = store.jobLog().firstOrNull { it.id == "$uri#$jobId" }?.jobName ?: "Print job",
          state = IppJob.STATE_CANCELED,
          message = "Canceled from this app.",
          updatedAt = System.currentTimeMillis(),
        ),
      )
      Unit
    }

    /** Jobs this app handed to the Android print system — states only. */
    AsyncFunction("listSystemJobs") { ->
      val current = activity ?: return@AsyncFunction emptyList<Map<String, Any?>>()
      PrintSystem.systemJobs(current).map {
        mapOf(
          "id" to it.id,
          "name" to it.name,
          "state" to it.state,
          "message" to it.message,
          "createdAt" to it.createdAt,
          "printer" to it.printer,
          "origin" to "system",
        )
      }
    }

    AsyncFunction("getJobLog") { ->
      store.jobLog().map {
        mapOf(
          "id" to it.id,
          "jobId" to it.jobId,
          "uri" to it.uri,
          "printer" to it.printerName,
          "name" to it.jobName,
          "state" to it.state,
          "message" to it.message,
          "updatedAt" to it.updatedAt,
          "origin" to "ipp",
        )
      }
    }

    AsyncFunction("clearJobLog") { ->
      store.clearJobLog()
      Unit
    }
  }

  /* ------------------------------------------------------------ internals --- */

  private var requestCounter = 0

  private fun nextRequestId(): Int {
    requestCounter += 1
    return requestCounter
  }

  private fun cacheFile(prefix: String): File {
    val dir = File(context.cacheDir, "printarena").apply { mkdirs() }
    return File(dir, "$prefix-${System.currentTimeMillis()}-${(0..9999).random()}.pdf")
  }

  /**
   * A picker hands back content:// URIs; the renderers read files. Copy once
   * into our cache (the grant lasts for this task) and never touch the
   * original.
   */
  private fun materialize(path: String): File {
    if (!path.startsWith("content://")) {
      // Our own tools (page subsetting, for one) hand back file:// URIs, not
      // plain paths; treating those as paths made every such file "missing".
      val file = if (path.startsWith("file://")) {
        File(Uri.parse(path).path ?: path.removePrefix("file://"))
      } else {
        File(path)
      }
      if (!file.exists()) throw Exception("The file to print is missing.")
      return file
    }
    val uri = Uri.parse(path)
    val name = context.contentResolver.query(uri, null, null, null, null)?.use { cursor ->
      if (cursor.moveToFirst()) {
        val index = cursor.getColumnIndex(android.provider.OpenableColumns.DISPLAY_NAME)
        if (index >= 0) cursor.getString(index) else null
      } else null
    } ?: "shared"
    val target = cacheFile("source-${name.replace(Regex("[^A-Za-z0-9._-]"), "_").take(40)}")
    val input = context.contentResolver.openInputStream(uri)
      ?: throw Exception("That file could not be opened.")
    input.use { source ->
      target.outputStream().use { sink -> source.copyTo(sink, 64 * 1024) }
    }
    if (target.length() == 0L) {
      target.delete()
      throw Exception("That file is empty.")
    }
    return target
  }

  /**
   * Keep only the chosen pages (1-based "1-4,7" syntax). Uses the same
   * document load discipline as the pdf engine: scratch files, not heap.
   */
  private fun subset(document: File, range: String): File {
    val pages = parsePageRange(range)
    if (pages.isEmpty()) throw Exception("That page range selects no pages.")
    val memory = com.tom_roush.pdfbox.io.MemoryUsageSetting.setupMixed(48L * 1024 * 1024)
    PrintSystem.scratchDir?.let { memory.setTempDir(it) }
    val output = cacheFile("subset")
    PDDocument.load(document, memory).use { pdf ->
      val count = pdf.numberOfPages
      if (pages.any { it < 1 || it > count }) {
        throw Exception("Page range is outside the document (it has $count pages).")
      }
      for (index in count - 1 downTo 0) {
        if (index + 1 !in pages) pdf.removePage(index)
      }
      pdf.save(output)
    }
    return output
  }

  private fun parsePageRange(range: String): Set<Int> {
    val pages = LinkedHashSet<Int>()
    for (part in range.split(',')) {
      val token = part.trim()
      if (token.isEmpty()) continue
      if (token.contains('-')) {
        val (from, to) = token.split('-', limit = 2)
        val start = from.trim().toIntOrNull()
          ?: throw Exception("“$from” is not a page number.")
        val end = to.trim().toIntOrNull()
          ?: throw Exception("“$to” is not a page number.")
        if (start > end) throw Exception("Page range $token runs backwards.")
        for (page in start..end) pages += page
      } else {
        pages += token.toIntOrNull()
          ?: throw Exception("“$token” is not a page number.")
      }
    }
    return pages
  }

  private fun startWatch(uri: String, jobId: Int, printerName: String?) {
    val key = "$uri#$jobId"
    if (watching.containsKey(key)) return
    val flag = AtomicBoolean(true)
    watching[key] = flag
    watchExecutor.execute {
      val startedAt = System.currentTimeMillis()
      var lastState = IppJob.STATE_QUEUED
      try {
        while (flag.get()) {
          val elapsed = System.currentTimeMillis() - startedAt
          if (elapsed > 5 * 60 * 1000) {
            emitJobState(
              uri, jobId, printerName, lastState,
              "No word from the printer for 5 minutes — check its panel; the job may still be running.",
              null, emptyList(), terminal = false,
            )
            break
          }
          try {
            val (host, port, path) = IppClient.parseUri(uri)
            val client = IppClient(host, port, path, IppClient.isTls(uri))
            val status = IppJob.status(client, nextRequestId(), jobId)
            lastState = status.state
            emitJobState(
              uri, jobId, printerName, status.state, status.message,
              status.sheetsCompleted, status.reasons, status.terminal,
            )
            store.recordJob(
              PrintJobsStore.JobLogEntry(
                id = key,
                jobId = jobId,
                uri = uri,
                printerName = printerName,
                jobName = store.jobLog().firstOrNull { it.id == key }?.jobName ?: "Print job",
                state = status.state,
                message = status.message,
                updatedAt = System.currentTimeMillis(),
              ),
            )
            if (status.terminal) break
          } catch (error: Exception) {
            // A poll that fails is not a job failure — say nothing yet and
            // try again; the 5-minute cap ends the wait honestly.
          }
          Thread.sleep(2_000)
        }
      } finally {
        watching.remove(key)
      }
    }
  }

  private fun emitJobState(
    uri: String,
    jobId: Int,
    printerName: String?,
    state: String,
    message: String,
    sheets: Int?,
    reasons: List<String>,
    terminal: Boolean,
  ) {
    try {
      sendEvent(
        "onJobState",
        mapOf(
          "id" to "$uri#$jobId",
          "uri" to uri,
          "jobId" to jobId,
          "printer" to printerName,
          "state" to state,
          "message" to message,
          "sheets" to sheets,
          "reasons" to reasons,
          "terminal" to terminal,
        ),
      )
    } catch (_: Exception) {
      // No listener yet — the job log already holds the latest state.
    }
  }

  private fun PrinterRef.toMap(): Map<String, Any?> = mapOf(
    "name" to name,
    "uri" to uri,
    "host" to host,
    "port" to port,
    "path" to path,
    "tls" to tls,
    "source" to source,
    "makeModel" to makeModel,
  )

  private fun PrinterCaps.toMap(): Map<String, Any?> = mapOf(
    "uri" to uri,
    "makeModel" to makeModel,
    "state" to printerState,
    "stateReasons" to stateReasons,
    "acceptingJobs" to acceptingJobs,
    "formats" to formats,
    "sides" to sides,
    "duplex" to duplexSupported,
    "colorModes" to colorModes,
    "qualities" to qualities,
    "media" to media,
    "mediaDefault" to mediaDefault,
    "trays" to trays.map { tray ->
      mapOf("source" to tray.source, "label" to tray.label, "mediaTypes" to tray.mediaTypes)
    },
    "mediaTypes" to mediaTypes,
    "resolutions" to resolutions.map { listOf(it.first, it.second) },
    "orientations" to orientations,
    "scalings" to scalings,
    "numberUp" to numberUp,
    "copiesRange" to copiesRange?.let { listOf(it.first, it.second) },
    "operations" to operations,
    "borderlessMedia" to borderlessMedia,
    "supportsIppPdf" to supportsIppPdf(),
  )
}
