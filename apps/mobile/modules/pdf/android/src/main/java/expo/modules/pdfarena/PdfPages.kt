package expo.modules.pdfarena

import android.content.Context
import com.tom_roush.pdfbox.cos.COSArray
import com.tom_roush.pdfbox.cos.COSBase
import com.tom_roush.pdfbox.cos.COSDictionary
import com.tom_roush.pdfbox.cos.COSName
import com.tom_roush.pdfbox.cos.COSObject
import com.tom_roush.pdfbox.io.MemoryUsageSetting
import com.tom_roush.pdfbox.multipdf.PDFCloneUtility
import com.tom_roush.pdfbox.pdmodel.PDDocument
import com.tom_roush.pdfbox.pdmodel.PDPage
import com.tom_roush.pdfbox.pdmodel.common.PDRectangle
import java.io.IOException

/**
 * Copying pages out of one document and into another.
 *
 * The library ships `PDDocument.importPage`, and it is only half a copy. Its
 * page dictionary is a shallow copy, so `/Resources` — the fonts, pictures and
 * forms a page draws through — still points into the document it came from.
 * That document is closed as soon as the next file in the queue is opened, and
 * from then on the pages in the result draw nothing: text with no font, images
 * with no stream. The library's own source warns about exactly this case
 * ("inherited resources of source document are not imported").
 *
 * That was the merge bug, and split, delete and rearrange had inherited it.
 *
 * This deep-copies a page properly, once, for every tool that needs a page —
 * the same approach the library's own merger takes, with two additions:
 *
 *  - `/Parent` is dropped *before* cloning. Cloning it would drag the source's
 *    entire page tree into the result, which is how a merge of two files ends
 *    up bigger than both of them put together.
 *  - resources a page only inherits (the usual shape of files from design
 *    tools) are taken from the nearest ancestor and given to the copy.
 */
object PdfPages {

  /**
   * Appends page [index] of [source] to [target] and returns the copy.
   *
   * [cloner] must be the one made for [target]: its cache is what stops a font
   * used on forty pages from being copied forty times.
   */
  fun copy(target: PDDocument, source: PDDocument, index: Int, cloner: Cloner): PDPage {
    val original = source.getPage(index)
    // The two boxes are kept apart on purpose. A page cut down for viewing has
    // a smaller crop box than its sheet, and setting one from the other trims
    // the result — print and bleed go with it.
    val mediaBox = boxOf(original.mediaBox)
    val cropBox = boxOf(original.cropBox)
    val rotation = original.rotation

    // A shallow copy of the page's own dictionary, minus the two entries that
    // point back into the document it came from: /Parent is the page tree, and
    // /B is an article thread, which has nothing to attach to here.
    val dictionary = COSDictionary(original.cosObject)
    dictionary.removeItem(COSName.PARENT)
    dictionary.removeItem(COSName.B)

    val carriesOwnResources = dictionary.containsKey(COSName.RESOURCES)

    // A page that cannot be cloned must fail loudly. Handing back a blank page
    // and calling the merge successful is the exact failure this fixes.
    val cloned = cloner.clone(dictionary) as? COSDictionary
      ?: throw PdfOpen.PdfFailure(
        "A page could not be copied. The file it is in may be damaged.",
        PdfOpen.PdfFailure.Kind.CORRUPT,
      )

    val page = PDPage(cloned)

    if (!carriesOwnResources) {
      // Nothing on the page itself: the dictionary it was cloned with may still
      // hold a reference to the source's shared resources, so replace it rather
      // than trust it.
      page.cosObject.removeItem(COSName.RESOURCES)

      val inherited = inheritedResources(original)
      if (inherited != null) {
        val resources = cloner.clone(inherited) as? COSDictionary
          ?: throw PdfOpen.PdfFailure(
            "A page's fonts and pictures could not be copied. The file may be damaged.",
            PdfOpen.PdfFailure.Kind.CORRUPT,
          )
        page.cosObject.setItem(COSName.RESOURCES, resources)
      }
    }

    // Structure-tree numbers are indices into the source's tree; carried over,
    // they would point at nothing.
    page.cosObject.removeItem(COSName.STRUCT_PARENTS)
    annotationsOf(page).forEach { annotation -> annotation.removeItem(COSName.STRUCT_PARENT) }

    // The boxes and the turn. All three can be inherited, and getting any of
    // them wrong is invisible until the file is opened.
    if (mediaBox != null) page.mediaBox = mediaBox
    if (cropBox != null) page.cropBox = cropBox
    page.rotation = rotation

    target.addPage(page)
    return page
  }

  /**
   * A fresh document for building a result.
   *
   * The objects cloned into it go to a scratch file as they arrive, so a merge
   * of twenty documents is bounded by free storage rather than by RAM. Without
   * that, every page of every file was held until the last one was copied.
   */
  fun newDocument(context: Context): PDDocument =
    PDDocument(
      MemoryUsageSetting.setupMixed(24L * 1024 * 1024).setTempDir(PdfFiles.cacheDir(context)),
    )

  /**
   * One cloner per destination, kept for the length of a run.
   *
   * `PDFCloneUtility` is the library's own deep copy, and it is what upstream
   * PDFBox uses for exactly this job.
   */
  class Cloner(target: PDDocument) {
    private val utility = PDFCloneUtility(target)

    /**
     * A clone failure is not something to paper over: a page copied without
     * its fonts or pictures is a blank page that looks like a success.
     */
    fun clone(value: Any?): COSBase? = try {
      utility.cloneForNewDocument(value)
    } catch (error: IOException) {
      throw PdfOpen.PdfFailure(
        "A page could not be copied: ${error.message ?: "the file may be damaged."}",
        PdfOpen.PdfFailure.Kind.CORRUPT,
      )
    }
  }

  /**
   * Resources from the nearest ancestor that has them.
   *
   * A page that inherits its resources is not unusual — it is what most files
   * written by design tools look like — and reading only the page is what made
   * extraction find nothing on them.
   */
  private fun inheritedResources(page: PDPage): COSDictionary? {
    var node: COSDictionary? = page.cosObject.getDictionaryObject(COSName.PARENT) as? COSDictionary
    var level = 0

    while (node != null && level < 32) {
      val dictionary = node.getDictionaryObject(COSName.RESOURCES) as? COSDictionary
      if (dictionary != null) return dictionary
      node = node.getDictionaryObject(COSName.PARENT) as? COSDictionary
      level += 1
    }

    return null
  }

  private fun annotationsOf(page: PDPage): List<COSDictionary> {
    val annotations =
      page.cosObject.getDictionaryObject(COSName.ANNOTS) as? COSArray ?: return emptyList()

    return (0 until annotations.size()).mapNotNull { position ->
      when (val entry = resolve(annotations.getObject(position))) {
        is COSDictionary -> entry
        else -> null
      }
    }
  }

  private fun resolve(value: COSBase?): COSBase? = if (value is COSObject) value.getObject() else value

  private fun boxOf(box: PDRectangle?): PDRectangle? =
    box?.let { PDRectangle(it.lowerLeftX, it.lowerLeftY, it.width, it.height) }
}
