package expo.modules.printarena

/**
 * IPP messages, encoded and decoded — RFC 8010 (wire format) and the
 * operations of RFC 8011 plus the PWG registry (Close-Job).
 *
 * Nothing here touches a socket or an Android class: bytes in, messages out.
 * That is deliberate — the printer protocol is the part that must be exactly
 * right, and it is the part that can be tested on any JVM against fixtures
 * built by an independent implementation (see `docs/PRINT.md`, "Protocol
 * proofs").
 *
 * The subset is what printing actually needs: Get-Printer-Attributes to ask a
 * printer what it can do, Print-Job to hand it a document, Get-Job(s)-Attributes
 * to watch the job, Cancel-Job to stop it. Values cover the types those
 * responses carry, including collections (`media-col-database` — the trays
 * and paper types).
 */
object IppProtocol {

  const val VERSION_MAJOR = 2
  const val VERSION_MINOR = 0

  // Operations. RFC 8011 for the originals; Close-Job is 0x003B in the PWG
  // registry (IPP 1.5) — CUPS and every current printer use that value.
  const val OP_PRINT_JOB = 0x0002
  const val OP_VALIDATE_JOB = 0x0004
  const val OP_CREATE_JOB = 0x0005
  const val OP_SEND_DOCUMENT = 0x0006
  const val OP_CANCEL_JOB = 0x0008
  const val OP_GET_JOB_ATTRIBUTES = 0x0009
  const val OP_GET_JOBS = 0x000A
  const val OP_GET_PRINTER_ATTRIBUTES = 0x000B
  const val OP_CLOSE_JOB = 0x003B

  // Attribute group tags.
  const val TAG_OPERATION = 0x01
  const val TAG_JOB = 0x02
  const val TAG_END = 0x03

  // Value tags (the ones this app speaks).
  const val TAG_UNSUPPORTED = 0x10
  const val TAG_DEFAULT = 0x11
  const val TAG_UNKNOWN = 0x12
  const val TAG_NO_VALUE = 0x13
  const val TAG_INTEGER = 0x21
  const val TAG_BOOLEAN = 0x22
  const val TAG_ENUM = 0x23
  const val TAG_OCTET_STRING = 0x30
  const val TAG_DATE_TIME = 0x31
  const val TAG_RESOLUTION = 0x32
  const val TAG_RANGE = 0x33
  const val TAG_BEGIN_COLLECTION = 0x34
  const val TAG_TEXT_WITH_LANGUAGE = 0x35
  const val TAG_NAME_WITH_LANGUAGE = 0x36
  const val TAG_END_COLLECTION = 0x37
  const val TAG_TEXT_WITHOUT_LANGUAGE = 0x41
  const val TAG_NAME_WITHOUT_LANGUAGE = 0x42
  const val TAG_KEYWORD = 0x44
  const val TAG_URI = 0x45
  const val TAG_URI_SCHEME = 0x46
  const val TAG_CHARSET = 0x47
  const val TAG_NATURAL_LANGUAGE = 0x48
  const val TAG_MIME_MEDIA_TYPE = 0x49
  const val TAG_MEMBER_ATTR_NAME = 0x4A

  // Status codes we translate into words a person can act on.
  const val STATUS_SUCCESSFUL_OK = 0x0000
  const val STATUS_CLIENT_ERROR_BAD_REQUEST = 0x0400
  const val STATUS_CLIENT_ERROR_NOT_FOUND = 0x0406
  const val STATUS_CLIENT_ERROR_DOCUMENT_FORMAT_NOT_SUPPORTED = 0x040E
  const val STATUS_CLIENT_ERROR_ATTRIBUTES_OR_VALUES_NOT_SUPPORTED = 0x040F
  const val STATUS_CLIENT_ERROR_CONFLICTING_ATTRIBUTES = 0x0413
  const val STATUS_SERVER_ERROR_INTERNAL_ERROR = 0x0500
  const val STATUS_SERVER_ERROR_OPERATION_NOT_SUPPORTED = 0x0501
  const val STATUS_SERVER_ERROR_SERVICE_UNAVAILABLE = 0x0502
  const val STATUS_SERVER_ERROR_VERSION_NOT_SUPPORTED = 0x0503
  const val STATUS_SERVER_ERROR_NOT_ACCEPTING_JOBS = 0x0506
  const val STATUS_SERVER_ERROR_BUSY = 0x0507

  /** One IPP message: a status (responses) or operation (requests), its id, its groups. */
  data class Message(val code: Int, val requestId: Int, val groups: List<Group>)

  /** A group of attributes (operation, job, …). */
  data class Group(val tag: Int, val attributes: List<Attribute>)

  /** One attribute: a name with one or more values (1setOf repeats values). */
  data class Attribute(val name: String, val values: List<Value>) {
    val value: Value?
      get() = values.firstOrNull()

    /** First value as text, or null. */
    fun text(): String? = (values.firstOrNull() as? Value.Str)?.text

    /** All values as text. */
    fun texts(): List<String> = values.filterIsInstance<Value.Str>().map { it.text }

    /** First value as an integer or enum, or null. */
    fun number(): Long? = (values.firstOrNull() as? Value.Num)?.number

    /** All values as integers/enums. */
    fun numbers(): List<Long> = values.filterIsInstance<Value.Num>().map { it.number }

    fun bool(): Boolean? = (values.firstOrNull() as? Value.Flag)?.on
  }

  /** A single attribute value, tagged as it arrived. */
  sealed class Value {
    /** text, name, keyword, uri, charset, naturalLanguage, mimeMediaType … */
    data class Str(val tag: Int, val text: String) : Value()

    /** integer (0x21) or enum (0x23). */
    data class Num(val tag: Int, val number: Long) : Value()

    data class Flag(val on: Boolean) : Value()

    data class Octets(val tag: Int, val bytes: ByteArray) : Value() {
      override fun equals(other: Any?): Boolean =
        other is Octets && tag == other.tag && bytes.contentEquals(other.bytes)

      override fun hashCode(): Int = 31 * tag + bytes.contentHashCode()
    }

    /** Resolution in x/y with units (3 = dpi, 4 = dots per centimetre). */
    data class Resolution(val x: Int, val y: Int, val units: Int) : Value()

    data class Range(val low: Int, val high: Int) : Value()

    /** A collection value (media-col …), with its member attributes. */
    data class Collection(val members: List<Attribute>) : Value() {
      fun member(name: String): Attribute? = members.firstOrNull { it.name == name }
    }

    /** Out-of-band values: unsupported, unknown, no-value. */
    data class OutOfBand(val tag: Int) : Value()
  }

  // ---------------------------------------------------------------- encoding

  /**
   * Build a request: header, operation group, optional job group, end tag,
   * then the document bytes for Print-Job / Send-Document.
   */
  fun request(
    operation: Int,
    requestId: Int,
    operationAttributes: List<Attribute>,
    jobAttributes: List<Attribute> = emptyList(),
    document: ByteArray? = null,
  ): ByteArray {
    val out = ArrayList<Byte>(256 + (document?.size ?: 0))
    out += VERSION_MAJOR.toByte()
    out += VERSION_MINOR.toByte()
    out += ((operation shr 8) and 0xFF).toByte()
    out += (operation and 0xFF).toByte()
    out += ((requestId ushr 24) and 0xFF).toByte()
    out += ((requestId ushr 16) and 0xFF).toByte()
    out += ((requestId ushr 8) and 0xFF).toByte()
    out += (requestId and 0xFF).toByte()

    writeGroup(out, TAG_OPERATION, operationAttributes)
    if (jobAttributes.isNotEmpty()) writeGroup(out, TAG_JOB, jobAttributes)
    out += TAG_END.toByte()

    document?.let { bytes -> for (b in bytes) out += b }
    return out.toByteArray()
  }

  private fun writeGroup(out: MutableList<Byte>, tag: Int, attributes: List<Attribute>) {
    out += tag.toByte()
    for (attribute in attributes) {
      val values = attribute.values
      if (values.isEmpty()) continue
      for ((index, value) in values.withIndex()) {
        if (index == 0) {
          writeValue(out, value, attribute.name)
        } else {
          // A repeated name-length of zero continues the same attribute.
          writeValue(out, value, "")
        }
      }
    }
  }

  private fun writeValue(out: MutableList<Byte>, value: Value, name: String) {
    val nameBytes = name.toByteArray(Charsets.UTF_8)
    val body = ArrayList<Byte>(32)

    when (value) {
      is Value.Str -> {
        out += value.tag.toByte()
        val text = value.text.toByteArray(Charsets.UTF_8)
        writeNameAndLength(out, nameBytes, text.size)
        for (b in text) out += b
        return
      }
      is Value.Num -> {
        out += value.tag.toByte()
        writeNameAndLength(out, nameBytes, 4)
        writeInt4(body, value.number.toInt())
      }
      is Value.Flag -> {
        out += TAG_BOOLEAN.toByte()
        writeNameAndLength(out, nameBytes, 1)
        body += if (value.on) 1.toByte() else 0.toByte()
      }
      is Value.Octets -> {
        out += value.tag.toByte()
        writeNameAndLength(out, nameBytes, value.bytes.size)
        for (b in value.bytes) out += b
        return
      }
      is Value.Resolution -> {
        out += TAG_RESOLUTION.toByte()
        writeNameAndLength(out, nameBytes, 9)
        writeInt4(body, value.x)
        writeInt4(body, value.y)
        body += value.units.toByte()
      }
      is Value.Range -> {
        out += TAG_RANGE.toByte()
        writeNameAndLength(out, nameBytes, 8)
        writeInt4(body, value.low)
        writeInt4(body, value.high)
      }
      is Value.Collection -> {
        out += TAG_BEGIN_COLLECTION.toByte()
        writeNameAndLength(out, nameBytes, 0)
        for (member in value.members) {
          val memberName = member.name.toByteArray(Charsets.UTF_8)
          // memberAttrName: a name-without-language tag carrying the member's name.
          out += TAG_MEMBER_ATTR_NAME.toByte()
          writeNameAndLength(out, ByteArray(0), memberName.size)
          for (b in memberName) out += b
          for ((index, memberValue) in member.values.withIndex()) {
            writeValue(out, memberValue, "")
          }
        }
        out += TAG_END_COLLECTION.toByte()
        writeNameAndLength(out, ByteArray(0), 0)
        return
      }
      is Value.OutOfBand -> {
        out += value.tag.toByte()
        writeNameAndLength(out, nameBytes, 0)
        return
      }
    }

    for (b in body) out += b
  }

  private fun writeNameAndLength(out: MutableList<Byte>, name: ByteArray, valueLength: Int) {
    out += ((name.size shr 8) and 0xFF).toByte()
    out += (name.size and 0xFF).toByte()
    for (b in name) out += b
    out += ((valueLength shr 8) and 0xFF).toByte()
    out += (valueLength and 0xFF).toByte()
  }

  private fun writeInt4(out: MutableList<Byte>, value: Int) {
    out += ((value ushr 24) and 0xFF).toByte()
    out += ((value ushr 16) and 0xFF).toByte()
    out += ((value ushr 8) and 0xFF).toByte()
    out += (value and 0xFF).toByte()
  }

  // ---------------------------------------------------------------- decoding

  /**
   * Parse a whole response. The document bytes of a response (there are none
   * for the operations we use) are ignored after the end tag.
   *
   * Throws [IppProtocolException] on anything malformed — a printer's bytes
   * are untrusted input, and a truncated message must fail loudly rather than
   * half-parse into a wrong answer.
   */
  fun decode(bytes: ByteArray): Message {
    try {
      require(bytes.size >= 8) { "IPP message is shorter than its header" }
      // bytes[0], bytes[1] — version; we accept whatever the printer says.
      val code = ((bytes[2].toInt() and 0xFF) shl 8) or (bytes[3].toInt() and 0xFF)
      val requestId = readInt4(bytes, 4)

      var offset = 8
      val groups = ArrayList<Group>()
      while (offset < bytes.size) {
        val tag = bytes[offset].toInt() and 0xFF
        offset += 1
        if (tag == TAG_END) break
        // Group tags are the low-numbered ones; anything else here is a
        // stray value tag, which means the message is not shaped as specified.
        require(tag == TAG_OPERATION || tag == TAG_JOB || tag in 0x04..0x0F) {
          "unexpected IPP group tag 0x%02x".format(tag)
        }
        val attributes = ArrayList<Attribute>()
        while (offset < bytes.size && !isGroupOrEnd(bytes, offset)) {
          val valueTag = bytes[offset].toInt() and 0xFF
          offset += 1
          val nameLength = ((bytes[offset].toInt() and 0xFF) shl 8) or (bytes[offset + 1].toInt() and 0xFF)
          offset += 2
          val name = String(bytes, offset, nameLength, Charsets.UTF_8)
          offset += nameLength
          val valueLength = ((bytes[offset].toInt() and 0xFF) shl 8) or (bytes[offset + 1].toInt() and 0xFF)
          offset += 2

          if (nameLength == 0 && name.isEmpty() && valueTag != TAG_MEMBER_ATTR_NAME && valueTag != TAG_END_COLLECTION && attributes.isEmpty()) {
            throw IppProtocolException("IPP value with no attribute to attach to")
          }

          if (valueTag == TAG_BEGIN_COLLECTION) {
            // The collection's own value is empty; members follow until end.
            val (members, next) = decodeCollectionMembers(bytes, offset)
            offset = next
            attach(attributes, name, Value.Collection(members))
          } else {
            val (value, next) = decodeValue(bytes, offset, valueLength, valueTag)
            offset = next
            attach(attributes, name, value)
          }
        }
        groups += Group(tag, attributes)
      }
      return Message(code, requestId, groups)
    } catch (error: IppProtocolException) {
      throw error
    } catch (error: Exception) {
      throw IppProtocolException("Malformed IPP response: ${error.message ?: "unknown"}")
    }
  }

  /**
   * True when `offset` points at a group tag or the end tag rather than a
   * value. Value tags all live at 0x10 and above; group tags at 0x01–0x0F —
   * the two ranges never overlap, which is what makes the split unambiguous.
   */
  private fun isGroupOrEnd(bytes: ByteArray, offset: Int): Boolean {
    if (offset >= bytes.size) return true
    val tag = bytes[offset].toInt() and 0xFF
    return tag in 0x01..0x0F
  }

  private fun decodeCollectionMembers(
    bytes: ByteArray,
    start: Int,
  ): Pair<List<Attribute>, Int> {
    var offset = start
    val members = ArrayList<Attribute>()
    var currentName: String? = null
    var currentValues = ArrayList<Value>()

    while (offset < bytes.size) {
      val valueTag = bytes[offset].toInt() and 0xFF
      offset += 1
      val nameLength = ((bytes[offset].toInt() and 0xFF) shl 8) or (bytes[offset + 1].toInt() and 0xFF)
      offset += 2
      val name = String(bytes, offset, nameLength, Charsets.UTF_8)
      offset += nameLength
      val valueLength = ((bytes[offset].toInt() and 0xFF) shl 8) or (bytes[offset + 1].toInt() and 0xFF)
      offset += 2

      when {
        valueTag == TAG_END_COLLECTION && nameLength == 0 -> {
          if (currentName != null) members += Attribute(currentName, currentValues)
          return members to offset
        }
        valueTag == TAG_MEMBER_ATTR_NAME -> {
          if (currentName != null) members += Attribute(currentName, currentValues)
          currentName = String(bytes, offset, valueLength, Charsets.UTF_8)
          currentValues = ArrayList()
          offset += valueLength
        }
        else -> {
          if (currentName == null) throw IppProtocolException("Collection member value without a name")
          if (valueTag == TAG_BEGIN_COLLECTION) {
            val (nested, next) = decodeCollectionMembers(bytes, offset)
            offset = next
            currentValues += Value.Collection(nested)
          } else {
            val (value, next) = decodeValue(bytes, offset, valueLength, valueTag)
            offset = next
            currentValues += value
          }
        }
      }
    }
    throw IppProtocolException("IPP collection ran out of bytes before end tag")
  }

  private fun decodeValue(bytes: ByteArray, offset: Int, length: Int, tag: Int): Pair<Value, Int> {
    val end = offset + length
    require(end <= bytes.size) { "IPP value runs past the end of the message" }

    val value: Value = when (tag) {
      TAG_INTEGER, TAG_ENUM -> {
        require(length == 4) { "integer/enum value must be 4 bytes" }
        Value.Num(tag, readInt4(bytes, offset).toLong())
      }
      TAG_BOOLEAN -> {
        require(length == 1) { "boolean value must be 1 byte" }
        Value.Flag(bytes[offset] != 0.toByte())
      }
      TAG_RESOLUTION -> {
        require(length == 9) { "resolution value must be 9 bytes" }
        Value.Resolution(readInt4(bytes, offset), readInt4(bytes, offset + 4), bytes[offset + 8].toInt() and 0xFF)
      }
      TAG_RANGE -> {
        require(length == 8) { "range value must be 8 bytes" }
        Value.Range(readInt4(bytes, offset), readInt4(bytes, offset + 4))
      }
      TAG_UNSUPPORTED, TAG_DEFAULT, TAG_UNKNOWN, TAG_NO_VALUE ->
        Value.OutOfBand(tag)
      TAG_TEXT_WITHOUT_LANGUAGE,
      TAG_NAME_WITHOUT_LANGUAGE,
      TAG_KEYWORD,
      TAG_URI,
      TAG_URI_SCHEME,
      TAG_CHARSET,
      TAG_NATURAL_LANGUAGE,
      TAG_MIME_MEDIA_TYPE ->
        Value.Str(tag, String(bytes, offset, length, Charsets.UTF_8))
      TAG_TEXT_WITH_LANGUAGE, TAG_NAME_WITH_LANGUAGE -> {
        // lang-length(2) + language + text-length(2) + text; we keep the text.
        require(length >= 4) { "text-with-language value is too short" }
        val languageLength = ((bytes[offset].toInt() and 0xFF) shl 8) or (bytes[offset + 1].toInt() and 0xFF)
        val textStart = offset + 2 + languageLength
        require(textStart + 2 <= end) { "text-with-language value is truncated" }
        val textLength = ((bytes[textStart].toInt() and 0xFF) shl 8) or (bytes[textStart + 1].toInt() and 0xFF)
        require(textStart + 2 + textLength <= end) { "text-with-language text is truncated" }
        Value.Str(tag, String(bytes, textStart + 2, textLength, Charsets.UTF_8))
      }
      else -> Value.Octets(tag, bytes.copyOfRange(offset, end))
    }
    return value to end
  }

  private fun attach(attributes: MutableList<Attribute>, name: String, value: Value) {
    val last = attributes.lastOrNull()
    when {
      // A zero-length name continues the previous attribute (canonical form,
      // what CUPS sends for every value after the first).
      name.isEmpty() -> {
        if (last == null) throw IppProtocolException("IPP continuation value with no previous attribute")
        attributes[attributes.size - 1] = last.copy(values = last.values + value)
      }
      // A repeated name in the same group is the same attribute: IPP names
      // are unique per group, and CUPS' reader builds a fresh attribute for
      // each — merging here is what makes 1setOf readable either way.
      last != null && last.name == name ->
        attributes[attributes.size - 1] = last.copy(values = last.values + value)
      else -> attributes += Attribute(name, listOf(value))
    }
  }

  private fun readInt4(bytes: ByteArray, offset: Int): Int =
    ((bytes[offset].toInt() and 0xFF) shl 24) or
      ((bytes[offset + 1].toInt() and 0xFF) shl 16) or
      ((bytes[offset + 2].toInt() and 0xFF) shl 8) or
      (bytes[offset + 3].toInt() and 0xFF)

  // ------------------------------------------------------------- conveniences

  /** The operation group of a decoded message (the first one). */
  fun Message.operationAttributes(): List<Attribute> =
    groups.firstOrNull { it.tag == TAG_OPERATION }?.attributes ?: emptyList()

  /** Every attribute in the message, by name, first match wins. */
  fun Message.attribute(name: String): Attribute? =
    groups.asSequence().flatMap { it.attributes.asSequence() }.firstOrNull { it.name == name }

  /** All job groups of a Get-Jobs response (one per job). */
  fun Message.jobGroups(): List<List<Attribute>> = groups.filter { it.tag == TAG_JOB }.map { it.attributes }

  /** Words for a status code — shown to the person, never swallowed. */
  fun statusText(code: Int): String = when (code) {
    STATUS_SUCCESSFUL_OK -> "Accepted by the printer."
    STATUS_CLIENT_ERROR_BAD_REQUEST -> "The printer rejected the request as malformed."
    STATUS_CLIENT_ERROR_NOT_FOUND -> "That printer or job no longer exists."
    STATUS_CLIENT_ERROR_DOCUMENT_FORMAT_NOT_SUPPORTED -> "The printer cannot read this document format."
    STATUS_CLIENT_ERROR_ATTRIBUTES_OR_VALUES_NOT_SUPPORTED -> "The printer does not accept one of these settings."
    STATUS_CLIENT_ERROR_CONFLICTING_ATTRIBUTES -> "The printer says these settings conflict."
    STATUS_SERVER_ERROR_INTERNAL_ERROR -> "The printer reported an internal error."
    STATUS_SERVER_ERROR_OPERATION_NOT_SUPPORTED -> "The printer does not support this operation."
    STATUS_SERVER_ERROR_SERVICE_UNAVAILABLE -> "The printer is not accepting work right now."
    STATUS_SERVER_ERROR_VERSION_NOT_SUPPORTED -> "The printer speaks an older printing protocol."
    STATUS_SERVER_ERROR_NOT_ACCEPTING_JOBS -> "The printer is not accepting jobs — check its panel for an error."
    STATUS_SERVER_ERROR_BUSY -> "The printer is busy."
    else -> when {
      code and 0xFF00 == 0x0400 -> "The printer refused the request (0x${code.toString(16)})."
      code and 0xFF00 == 0x0500 -> "The printer failed the request (0x${code.toString(16)})."
      else -> "The printer answered with an unexpected status (0x${code.toString(16)})."
    }
  }

  /** True for any 2xx-class IPP status (successful-ok family). */
  fun isSuccess(code: Int): Boolean = code in 0x0000..0x000F
}

/** A printer's bytes did not make sense — always surfaced, never guessed past. */
class IppProtocolException(message: String) : Exception(message)
