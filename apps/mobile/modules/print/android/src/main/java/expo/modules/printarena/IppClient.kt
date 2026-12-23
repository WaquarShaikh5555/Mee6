package expo.modules.printarena

import java.io.BufferedInputStream
import java.io.File
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InputStream
import java.io.OutputStream
import java.net.InetSocketAddress
import java.net.Socket
import javax.net.ssl.SSLSocket
import javax.net.ssl.SSLSocketFactory

/**
 * The transport half of printing: IPP over HTTP, the only wire form `ipp://`
 * and `ipps://` denote (RFC 8016). One request, one response, `Connection:
 * close` — printers are embedded web servers, and keep-alive adds nothing
 * here but states to get wrong.
 *
 * Framing comes from HTTP's `Content-Length`, so a response is read exactly
 * once, in full, with a hard cap: a printer's bytes are untrusted and a
 * hostile length must not turn into an allocation.
 *
 * No cleartext-traffic flag is ever needed: sockets are opened directly, the
 * platform's network security policy for the app's own raw sockets does not
 * apply to a TLS-upgraded `SSLSocket`, and `ipps://` uses the default
 * `SSLSocketFactory` (TLS 1.2+, system trust store).
 */
class IppClient(
  private val host: String,
  private val port: Int,
  private val path: String,
  private val tls: Boolean,
  private val connectTimeoutMs: Int = 5_000,
  private val readTimeoutMs: Int = 15_000,
) {

  companion object {
    /** Largest response we will buffer — capabilities lists are kilobytes. */
    const val MAX_RESPONSE_BYTES = 16 * 1024 * 1024

    /** Default IPP path when a discovery record does not carry one. */
    const val DEFAULT_PATH = "/ipp/print"

    /**
     * Parse a printer URI: `ipp://host:631/ipp/print`, `ipps://host/ipp/print`,
     * or the bare `host:631/ipp/print` people paste from a printer panel.
     * Returns a triple of (host, port, path) or throws with a message the
     * screen can show verbatim.
     */
    fun parseUri(raw: String): Triple<String, Int, String> {
      var text = raw.trim()
      var tls = false
      when {
        text.startsWith("ipps://", ignoreCase = true) -> { tls = true; text = text.substring(7) }
        text.startsWith("ipp://", ignoreCase = true) -> { text = text.substring(6) }
        text.startsWith("http://", ignoreCase = true) -> text = text.substring(7)
        text.startsWith("https://", ignoreCase = true) -> { tls = true; text = text.substring(8) }
      }
      val slash = text.indexOf('/')
      val authority = if (slash >= 0) text.substring(0, slash) else text
      val path = if (slash >= 0) text.substring(slash) else DEFAULT_PATH
      if (authority.isEmpty()) throw IppClientException("That printer address has no host: $raw")
      val colon = authority.lastIndexOf(':')
      val host: String
      val port: Int
      val afterColon = if (colon > 0) authority.substring(colon + 1) else ""
      if (colon > 0 && afterColon.isNotEmpty() && afterColon.all { it.isDigit() }) {
        host = authority.substring(0, colon)
        port = afterColon.toInt()
      } else {
        host = authority
        port = 631
      }
      if (host.isEmpty()) throw IppClientException("That printer address has no host: $raw")
      return Triple(host, port, path)
    }

    /** True when a URI uses TLS (ipps:// or https://). */
    fun isTls(raw: String): Boolean {
      val t = raw.trim().lowercase()
      return t.startsWith("ipps://") || t.startsWith("https://")
    }
  }

  /** One round trip: send an encoded request, decode the response body. */
  fun exchange(request: ByteArray): IppProtocol.Message = exchangeWith(request, null)

  /**
   * Same round trip, but the IPP message's document part is streamed from
   * [document] instead of held in memory — a photo PDF can be gigabytes of
   * ambition and must never become a byte array.
   */
  fun exchangeStreaming(request: ByteArray, document: File): IppProtocol.Message =
    exchangeWith(request, document)

  private fun exchangeWith(request: ByteArray, document: File?): IppProtocol.Message {
    val socket = openSocket()
    try {
      val out: OutputStream = socket.getOutputStream()
      val input: InputStream = BufferedInputStream(socket.getInputStream())

      val contentLength = request.size + (document?.length() ?: 0L)
      val head = buildString {
        append("POST ").append(path).append(" HTTP/1.1\r\n")
        append("Host: ").append(host).append(':').append(port).append("\r\n")
        append("Content-Type: application/ipp\r\n")
        append("Content-Length: ").append(contentLength).append("\r\n")
        append("Connection: close\r\n")
        append("\r\n")
      }
      out.write(head.toByteArray(Charsets.US_ASCII))
      out.write(request)
      document?.let { file ->
        file.inputStream().use { input1 -> input1.copyTo(out, 64 * 1024) }
      }
      out.flush()

      val (status, body) = readHttpResponse(input)
      if (body.isEmpty()) throw IppClientException("The printer sent an empty reply (HTTP $status).")
      // Printers answer 200; some firmwares answer 4xx/5xx with a valid IPP
      // body carrying the real status — decode the body either way, and only
      // complain when the body is not IPP at all.
      if (body.size < 8 || body[0] != IppProtocol.VERSION_MAJOR.toByte()) {
        throw IppClientException("The printer answered HTTP $status with something that is not a printing response.")
      }
      return IppProtocol.decode(body)
    } catch (error: IppProtocolException) {
      throw error
    } catch (error: IppClientException) {
      throw error
    } catch (error: EOFException) {
      throw IppClientException("The printer closed the connection before answering.")
    } catch (error: IOException) {
      throw IppClientException(connectionMessage(error))
    } finally {
      try { socket.close() } catch (_: IOException) {}
    }
  }

  /** Get-Printer-Attributes for this client's URI — the capabilities query. */
  fun printerAttributes(requestId: Int, requested: List<String>? = null): IppProtocol.Message {
    val attrs = ArrayList<IppProtocol.Attribute>()
    attrs += IppProtocol.Attribute("attributes-charset", listOf(IppProtocol.Value.Str(IppProtocol.TAG_CHARSET, "utf-8")))
    attrs += IppProtocol.Attribute(
      "attributes-natural-language",
      listOf(IppProtocol.Value.Str(IppProtocol.TAG_NATURAL_LANGUAGE, "en")),
    )
    attrs += IppProtocol.Attribute("printer-uri", listOf(IppProtocol.Value.Str(IppProtocol.TAG_URI, uriString())))
    if (requested != null) {
      attrs += IppProtocol.Attribute(
        "requested-attributes",
        requested.map { IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, it) },
      )
    } else {
      attrs += IppProtocol.Attribute("requested-attributes", listOf(IppProtocol.Value.Str(IppProtocol.TAG_KEYWORD, "all")))
    }
    return exchange(IppProtocol.request(IppProtocol.OP_GET_PRINTER_ATTRIBUTES, requestId, attrs))
  }

  /** The printer's own URI as it should appear in requests. */
  fun uriString(): String = (if (tls) "ipps://" else "ipp://") +
    (if (port == 631) host else "$host:$port") + path

  private fun openSocket(): Socket {
    val plain = Socket()
    try {
      plain.connect(InetSocketAddress(host, port), connectTimeoutMs)
      plain.soTimeout = readTimeoutMs
      plain.tcpNoDelay = true
      if (!tls) return plain

      // getDefault() is declared to return the base SocketFactory; the
      // platform always hands back an SSLSocketFactory, which has the
      // layered createSocket overload we need.
      val factory = SSLSocketFactory.getDefault() as SSLSocketFactory
      val secure = factory.createSocket(plain, host, port, true) as SSLSocket
      secure.startHandshake()
      return secure
    } catch (error: IOException) {
      try { plain.close() } catch (_: IOException) {}
      throw IppClientException(connectionMessage(error))
    }
  }

  private fun readHttpResponse(input: InputStream): Pair<Int, ByteArray> {
    val headerBytes = ByteArrayOutputStream(512)
    // Classic CRLF CRLF state machine: 0 -> \r -> \n -> \r -> \n (done).
    var state = 0
    val cr = '\r'.code
    val lf = '\n'.code
    while (state < 4) {
      val b = input.read()
      if (b < 0) throw IppClientException("The printer closed the connection mid-reply.")
      headerBytes.write(b)
      state = when (state) {
        0 -> if (b == cr) 1 else 0
        1 -> if (b == lf) 2 else if (b == cr) 1 else 0
        2 -> if (b == cr) 3 else 0
        else -> if (b == lf) 4 else if (b == cr) 1 else 0
      }
      if (headerBytes.size() > 16 * 1024) throw IppClientException("The printer sent an oversized reply header.")
    }
    val headerText = headerBytes.toString(Charsets.US_ASCII.name())
    val statusLine = headerText.lineSequence().firstOrNull().orEmpty()
    val status = statusLine.split(' ').getOrNull(1)?.toIntOrNull()
      ?: throw IppClientException("The printer sent an unparseable reply: $statusLine.take(60)")

    var contentLength: Int? = null
    for (line in headerText.lineSequence().drop(1)) {
      val colon = line.indexOf(':')
      if (colon <= 0) continue
      val key = line.substring(0, colon).trim().lowercase()
      if (key == "content-length") contentLength = line.substring(colon + 1).trim().toIntOrNull()
    }

    val length = contentLength
      ?: throw IppClientException("The printer's reply did not say how long it is.")
    if (length < 0 || length > MAX_RESPONSE_BYTES) {
      throw IppClientException("The printer announced a reply of $length bytes — refusing to read it.")
    }
    val body = ByteArray(length)
    var read = 0
    while (read < length) {
      val n = input.read(body, read, length - read)
      if (n < 0) throw IppClientException("The printer's reply was cut short ($read of $length bytes).")
      read += n
    }
    // Drain to the declared end so a keep-alive peer cannot desynchronise us
    // (Connection: close means EOF is expected and fine).
    try { while (input.read() >= 0) { /* discard */ } } catch (_: IOException) {}
    return status to body
  }

  private fun connectionMessage(error: IOException): String {
    val cause = error.message ?: error.javaClass.simpleName
    return when {
      cause.contains("Connection refused", ignoreCase = true) ->
        "Nothing is listening at $host:$port — check the printer is on and its IPP/printing port is enabled."
      cause.contains("timed out", ignoreCase = true) || cause.contains("Timeout", ignoreCase = true) ->
        "The printer at $host:$port did not answer in time — it may be asleep, out of range, or on another network."
      cause.contains("Unknown host", ignoreCase = true) ->
        "The printer's name could not be resolved — are you on the same Wi-Fi?"
      cause.contains("SSL", ignoreCase = true) || cause.contains("TLS", ignoreCase = true) ||
        cause.contains("certificate", ignoreCase = true) ->
        "The secure connection to the printer failed: $cause"
      else -> "Could not reach the printer at $host:$port: $cause"
    }
  }
}

/** Transport-level failure, always shown to the person — never swallowed. */
class IppClientException(message: String) : Exception(message)
