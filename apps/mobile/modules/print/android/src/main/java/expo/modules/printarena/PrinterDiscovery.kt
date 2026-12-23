package expo.modules.printarena

import android.content.Context
import android.net.nsd.NsdManager
import android.net.nsd.NsdServiceInfo
import android.os.Build
import android.os.Handler
import android.os.Looper
import java.net.Inet4Address

/**
 * One printer as the app knows it: where it lives (`ipp://host:port/path`)
 * plus what discovery could learn about it before capabilities are queried.
 *
 * Nothing here is a capability claim — `makeModel` and `extras` are hints
 * from the printer's own discovery record; the truth about what a printer can
 * do comes from Get-Printer-Attributes (see [IppClient.printerAttributes]).
 */
data class PrinterRef(
  val name: String,
  val uri: String,
  val host: String,
  val port: Int,
  val path: String,
  val tls: Boolean,
  val source: String,
  val makeModel: String?,
  val extras: Map<String, String>,
) {
  companion object {
    const val SOURCE_NETWORK = "network"
    const val SOURCE_MANUAL = "manual"
    const val SOURCE_SAVED = "saved"

    /** Build a ref from a user-supplied address (manual add / saved entry). */
    fun fromUri(raw: String, name: String?, source: String): PrinterRef {
      val (host, port, path) = IppClient.parseUri(raw)
      val tls = IppClient.isTls(raw)
      val scheme = if (tls) "ipps" else "ipp"
      val pretty = name?.takeIf { it.isNotBlank() } ?: host
      return PrinterRef(
        name = pretty,
        uri = "$scheme://$host:$port$path",
        host = host,
        port = port,
        path = path,
        tls = tls,
        source = source,
        makeModel = null,
        extras = emptyMap(),
      )
    }
  }
}

/**
 * mDNS/Bonjour discovery of IPP printers (`_ipp._tcp` and `_ipps._tcp`).
 *
 * Notes worth writing down:
 *  - TXT records arrive with the resolved service on every supported API;
 *    `NsdServiceInfo.attributes` is read defensively because firmwares vary.
 *  - `resolveService` is deprecated as of API 34 in favour of a callback
 *    registration that does not exist for our use on older devices — it still
 *    functions on current releases, and the deprecation is suppressed here
 *    with that reasoning attached.
 *  - Discovery only sees printers on networks the phone is part of. A printer
 *    in Wi-Fi Direct mode hosts its own network: joining it (system Wi-Fi
 *    settings) puts the phone on that network and the same discovery finds
 *    it — no location permission, ever.
 */
class PrinterDiscovery(context: Context) {

  private val nsd: NsdManager = context.getSystemService(Context.NSD_SERVICE) as NsdManager
  private val mainHandler = Handler(Looper.getMainLooper())
  private val found = LinkedHashMap<String, PrinterRef>()
  private val resolvedNames = HashSet<String>()
  private var browseIpp: NsdManager.DiscoveryListener? = null
  private var browseIpps: NsdManager.DiscoveryListener? = null
  private var resolveListener: NsdManager.ResolveListener? = null
  private var stopped = true
  private var pendingResolves = 0
  private var onFound: ((PrinterRef) -> Unit)? = null
  private var onDone: ((List<PrinterRef>) -> Unit)? = null
  private var onError: ((String) -> Unit)? = null
  private val finishRunnable = Runnable { stop() }

  /**
   * Browse both IPP service types for [windowMs], reporting each distinct
   * printer as it resolves and the full list when the window closes.
   * All callbacks arrive on the main thread.
   */
  fun start(
    windowMs: Long = 8_000,
    onFound: (PrinterRef) -> Unit,
    onDone: (List<PrinterRef>) -> Unit,
    onError: (String) -> Unit,
  ) {
    stop()
    this.onFound = onFound
    this.onDone = onDone
    this.onError = onError
    found.clear()
    resolvedNames.clear()
    stopped = false
    pendingResolves = 0

    resolveListener = object : NsdManager.ResolveListener {
      override fun onResolveFailed(serviceInfo: NsdServiceInfo, errorCode: Int) {
        mainHandler.post { pendingResolves = (pendingResolves - 1).coerceAtLeast(0); settleIfIdle() }
      }

      override fun onServiceResolved(serviceInfo: NsdServiceInfo) {
        mainHandler.post {
          pendingResolves = (pendingResolves - 1).coerceAtLeast(0)
          if (stopped) return@post
          merge(serviceInfo)
          settleIfIdle()
        }
      }
    }

    browseIpp = browseListener("_ipp._tcp")
    browseIpps = browseListener("_ipps._tcp")

    try {
      nsd.discoverServices("_ipp._tcp", NsdManager.PROTOCOL_DNS_SD, browseIpp!!)
      nsd.discoverServices("_ipps._tcp", NsdManager.PROTOCOL_DNS_SD, browseIpps!!)
    } catch (error: SecurityException) {
      // Android 13+ requires NEARBY_WIFI_DEVICES for discovery. The screen
      // requests it before calling in; if it was refused, say so plainly.
      stop()
      onError("Nearby-device discovery was not granted — allow it in Settings, or add the printer by its address.")
      return
    } catch (error: IllegalArgumentException) {
      stop()
      onError("Discovery could not start: ${error.message ?: "unknown"}")
      return
    }

    mainHandler.postDelayed(finishRunnable, windowMs)
  }

  /** End browsing now; [onDone] still fires with whatever was found. */
  fun stop() {
    stopped = true
    mainHandler.removeCallbacks(finishRunnable)
    browseIpp?.let { listener -> safely { nsd.stopServiceDiscovery(listener) } }
    browseIpps?.let { listener -> safely { nsd.stopServiceDiscovery(listener) } }
    browseIpp = null
    browseIpps = null
    // Give in-flight resolves a moment; their callbacks decrement and settle.
    settleIfIdle()
  }

  private fun settleIfIdle() {
    if (!stopped || pendingResolves > 0) return
    val done = onDone ?: return
    val list = found.values.toList()
    onDone = null
    onFound = null
    onError = null
    done(list)
  }

  private fun browseListener(type: String): NsdManager.DiscoveryListener =
    object : NsdManager.DiscoveryListener {
      override fun onDiscoveryStarted(serviceType: String) {}

      override fun onServiceFound(serviceInfo: NsdServiceInfo) {
        if (stopped) return
        val name = serviceInfo.serviceName ?: return
        if (!serviceInfo.serviceType.startsWith(type)) return
        synchronized(this@PrinterDiscovery) {
          if (name in resolvedNames) return
          resolvedNames += name
          pendingResolves++
        }
        try {
          @Suppress("DEPRECATION") // deprecated in API 34; still the only
          // cross-version way to obtain host+port+TXT for a found service.
          nsd.resolveService(serviceInfo, resolveListener!!)
        } catch (error: Exception) {
          mainHandler.post { pendingResolves = (pendingResolves - 1).coerceAtLeast(0); settleIfIdle() }
        }
      }

      override fun onServiceLost(serviceInfo: NsdServiceInfo) {
        // A printer that vanishes mid-window simply is not in the final list.
      }

      override fun onDiscoveryStopped(serviceType: String) {}
      override fun onStartDiscoveryFailed(serviceType: String, errorCode: Int) {
        mainHandler.post {
          onError?.invoke("Discovery failed to start (error $errorCode) — is Wi-Fi on?")
        }
      }

      override fun onStopDiscoveryFailed(serviceType: String, errorCode: Int) {}
    }

  private fun merge(info: NsdServiceInfo) {
    val hostAddress = hostOf(info) ?: return
    val port = info.port.takeIf { it > 0 } ?: 631
    val txt = txtOf(info)
    val tls = info.serviceType.contains("_ipps") || txt["tls"]?.equals("true", true) == true
    val path = (txt["path"] ?: txt["rp"] ?: IppClient.DEFAULT_PATH).let {
      if (it.startsWith("/")) it else "/$it"
    }
    val scheme = if (tls) "ipps" else "ipp"
    val uri = "$scheme://$hostAddress:$port$path"
    val name = info.serviceName?.takeIf { it.isNotBlank() } ?: hostAddress
    val model = txt["ty"] ?: txt["usb_MDL"]?.let { make ->
      txt["usb_MFG"]?.let { "$it $make" } ?: make
    } ?: txt["note"]

    val ref = PrinterRef(
      name = name,
      uri = uri,
      host = hostAddress,
      port = port,
      path = path,
      tls = tls,
      source = PrinterRef.SOURCE_NETWORK,
      makeModel = model,
      extras = txt,
    )
    val isNew = synchronized(this) { found.put(uri, ref) == null }
    if (isNew) mainHandler.post { onFound?.invoke(ref) }
  }

  private fun hostOf(info: NsdServiceInfo): String? {
    val host = info.host ?: return null
    // Prefer a v4 literal: IPP printers overwhelmingly speak v4, and a v6
    // literal with zone ids confuses older firmware.
    return host.hostAddress?.let { address ->
      if (host is Inet4Address) address else address.substringBefore('%')
    }
  }

  @Suppress("UNCHECKED_CAST", "DEPRECATION")
  private fun txtOf(info: NsdServiceInfo): Map<String, String> = try {
    val attributes = info.attributes ?: return emptyMap()
    // Values arrive as byte[] on some releases and String on others; both
    // decode to the same thing for the ASCII keys printers actually send.
    attributes.entries.associate { (key, value) ->
      key to when (value) {
        is ByteArray -> String(value, Charsets.UTF_8)
        else -> value?.toString() ?: ""
      }
    }
  } catch (error: Throwable) {
    emptyMap()
  }

  private inline fun safely(block: () -> Unit) {
    try { block() } catch (_: Exception) { }
  }
}
