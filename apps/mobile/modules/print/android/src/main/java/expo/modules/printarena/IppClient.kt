package expo.modules.printarena

import java.io.BufferedInputStream
import java.io.File
import java.io.ByteArrayOutputStream
import java.io.EOFException
import java.io.IOException
import java.io.InterruptedIOException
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
 * A response is framed the way HTTP allows it to be: `Content-Length`,
 * `Transfer-Encoding: chunked`, or — printers that answer HTTP/1.0 style —
 * simply closing the connection when done. Whichever form arrives, the body
 * is read once, in full, with a hard cap: a printer's bytes are untrusted and
 * a hostile length must not turn into an allocation.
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
      return try {
        IppProtocol.decode(body)
      } catch (error: IppProtocolException) {
        throw IppClientException(
          "The printer's reply was not a readable printing response. (${error.message ?: "malformed bytes"})",
        )
      }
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
    // Headers end at the first blank line. Embedded web servers sometimes end
    // their lines with a bare LF instead of CRLF, so the terminator is the
    // blank line itself, not any particular byte pair.
    val headerBytes = ByteArrayOutputStream(512)
    val line = StringBuilder()
    var seenLine = false
    val lf = '\n'.code
    while (true) {
      val b = input.read()
      if (b < 0) throw IppClientException("The printer closed the connection mid-reply.")
      headerBytes.write(b)
      if (headerBytes.size() > 16 * 1024) throw IppClientException("The printer sent an oversized reply header.")
      if (b != lf) {
        line.append(b.toChar())
        continue
      }
      val text = if (line.isNotEmpty() && line.last() == '\r') line.substring(0, line.length - 1) else line.toString()
      line.setLength(0)
      if (text.isEmpty() && seenLine) break
      seenLine = true
    }
    val headerText = headerBytes.toString(Charsets.US_ASCII.name())
    val statusLine = headerText.lineSequence().firstOrNull().orEmpty()
    val status = statusLine.split(' ').getOrNull(1)?.toIntOrNull()
      ?: throw IppClientException("The printer sent an unparseable reply: $statusLine.take(60)")

    var contentLength: Int? = null
    var chunked = false
    for (headerLine in headerText.lineSequence().drop(1)) {
      val colon = headerLine.indexOf(':')
      if (colon <= 0) continue
      val key = headerLine.substring(0, colon).trim().lowercase()
      val value = headerLine.substring(colon + 1).trim()
      when (key) {
        "content-length" -> contentLength = value.toIntOrNull()
        "transfer-encoding" -> chunked = value.lowercase().contains("chunked")
      }
    }

    val body = when {
      chunked -> readChunkedBody(input)
      contentLength != null -> {
        val length = contentLength
        if (length < 0 || length > MAX_RESPONSE_BYTES) {
          throw IppClientException("The printer announced a reply of $length bytes — refusing to read it.")
        }
        readExactly(input, length)
      }
      // Neither: the printer answers and closes when done (HTTP/1.0 style).
      // Read until it does — or until the read timeout fires with the reply
      // already in hand, which happens when a server ignores `Connection:
      // close`; the decode afterwards decides whether the body was complete.
      else -> readUntilEnd(input)
    }
    return status to body
  }

  private fun readExactly(input: InputStream, length: Int): ByteArray {
    val body = ByteArray(length)
    var read = 0
    while (read < length) {
      val n = input.read(body, read, length - read)
      if (n < 0) throw IppClientException("The printer's reply was cut short ($read of $length bytes).")
      read += n
    }
    return body
  }

  /** One header or trailer line, LF- or CRLF-terminated, without the terminator. */
  private fun readLine(input: InputStream): String {
    val bytes = ByteArrayOutputStream(64)
    val lf = '\n'.code
    while (true) {
      val b = input.read()
      if (b < 0) throw IppClientException("The printer closed the connection mid-reply.")
      if (b == lf) break
      bytes.write(b)
      if (bytes.size() > 16 * 1024) throw IppClientException("The printer sent an oversized reply line.")
    }
    val text = bytes.toString(Charsets.US_ASCII.name())
    return if (text.endsWith('\r')) text.dropLast(1) else text
  }

  private fun readChunkedBody(input: InputStream): ByteArray {
    val body = ByteArrayOutputStream(8 * 1024)
    while (true) {
      val sizeLine = readLine(input)
      val size = sizeLine.substringBefore(';').trim().toIntOrNull(16)
        ?: throw IppClientException("The printer sent a malformed chunked reply: ${sizeLine.take(40)}")
      if (size == 0) {
        // Optional trailer fields, then the final blank line. A server that
        // closes right after the zero chunk has still sent a complete body.
        try {
          while (readLine(input).isNotEmpty()) { /* trailers: ignored */ }
        } catch (_: IppClientException) { /* nothing left to read */ }
        break
      }
      if (size < 0 || body.size() + size > MAX_RESPONSE_BYTES) {
        throw IppClientException("The printer sent more than $MAX_RESPONSE_BYTES bytes — refusing to read it.")
      }
      body.write(readExactly(input, size))
      // The chunk's own CRLF (or a bare LF from a broken sender).
      readLine(input)
    }
    return body.toByteArray()
  }

  private fun readUntilEnd(input: InputStream): ByteArray {
    val body = ByteArrayOutputStream(8 * 1024)
    val buffer = ByteArray(16 * 1024)
    try {
      while (true) {
        val n = input.read(buffer)
        if (n < 0) break
        body.write(buffer, 0, n)
        if (body.size() > MAX_RESPONSE_BYTES) {
          throw IppClientException("The printer sent more than $MAX_RESPONSE_BYTES bytes — refusing to read it.")
        }
      }
    } catch (error: InterruptedIOException) {
      // Read timeout with the socket still open. Bytes in hand? Let the
      // decode judge completeness; nothing at all is a plain non-answer.
      if (body.size() == 0) {
        throw IppClientException("The printer did not answer — check it is on and on the same network.")
      }
    }
    return body.toByteArray()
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
