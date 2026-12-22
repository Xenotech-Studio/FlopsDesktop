"""Read-only PDF/DOCX extraction with offsets into one canonical Unicode text."""
from __future__ import annotations

import hashlib
import importlib
from pathlib import Path
import tempfile
from urllib.parse import urlsplit
from urllib.request import HTTPRedirectHandler, Request, build_opener
import zipfile

MAX_BYTES = 50 * 1024 * 1024


class DocumentError(Exception):
    pass


class HTTPSRedirectHandler(HTTPRedirectHandler):
    def redirect_request(self, req, fp, code, msg, headers, newurl):
        if urlsplit(newurl).scheme.lower() != "https":
            raise DocumentError("Download failed: redirects must use HTTPS")
        return super().redirect_request(req, fp, code, msg, headers, newurl)


def _dependency(module, package):
    try:
        return importlib.import_module(module)
    except ImportError as exc:
        raise DocumentError(
            f"Missing document parser dependency {package}. Install in the executor Python "
            f"environment: python -m pip install {package}; for bundled executors, update/rebuild the runtime."
        ) from exc


def _download(url, target):
    if urlsplit(url).scheme.lower() != "https" or not urlsplit(url).hostname:
        raise DocumentError("Download failed: only HTTPS URLs are supported")
    try:
        from ..shared.tls import build_https_handler

        opener = build_opener(build_https_handler(), HTTPSRedirectHandler())
        with opener.open(Request(url, headers={"User-Agent": "Flops-document-parse"}), timeout=30) as response:
            size = 0
            with target.open("wb") as output:
                while chunk := response.read(64 * 1024):
                    size += len(chunk)
                    if size > MAX_BYTES:
                        raise DocumentError("Document exceeds the 50 MiB input limit")
                    output.write(chunk)
    except DocumentError:
        raise
    except Exception as exc:
        # Signed COS URLs can contain credentials; never echo them in error output.
        raise DocumentError(f"Download failed ({type(exc).__name__}); check the HTTPS URL, expiry and network access") from exc


def _parse(path):
    if not path.is_file():
        raise DocumentError("File not found or not a regular file")
    if path.stat().st_size > MAX_BYTES:
        raise DocumentError("Document exceeds the 50 MiB input limit")
    with path.open("rb") as source:
        magic = source.read(1024)
    if b"%PDF-" in magic:
        kind = "pdf"
    elif zipfile.is_zipfile(path):
        with zipfile.ZipFile(path) as archive:
            kind = "docx" if "word/document.xml" in archive.namelist() else "unsupported"
    else:
        kind = "unsupported"
    if kind == "unsupported":
        raise DocumentError("Unsupported document type; only PDF and DOCX are supported")

    blocks = []
    parts = []
    offset = 0

    def append(page, block_type, text):
        nonlocal offset
        text = text.strip()
        if not text:
            return
        if parts:
            offset += 2  # canonical separator: two LF characters
        blocks.append(dict(page=page, index=len(blocks), type=block_type, text=text,
                           char_start=offset, char_end=offset + len(text)))
        parts.append(text)
        offset += len(text)

    metadata = {"format": kind, "offset_unit": "unicode_codepoint", "page_numbering": "one_based"}
    if kind == "pdf":
        fitz = _dependency("fitz", "PyMuPDF")
        with fitz.open(path) as document:
            if document.needs_pass:
                raise DocumentError("Encrypted PDF requires a password; password input is not supported")
            metadata.update(page_count=len(document), title=(document.metadata or {}).get("title", ""))
            for page in document:
                for block in page.get_text("blocks", sort=True):
                    if block[6] == 0:
                        append(page.number + 1, "paragraph", block[4])
        metadata["limitations"] = ["No OCR; PDF text regions are paragraphs, without semantic heading/table recognition."]
    else:
        docx = _dependency("docx", "python-docx")
        from docx.table import Table
        from docx.text.paragraph import Paragraph
        from docx.oxml.ns import qn
        document = docx.Document(path)
        metadata.update(page_count=None, title=document.core_properties.title or "", page_numbering="unavailable")
        metadata["limitations"] = ["DOCX has no reliable rendered pagination: page_count and block.page are null. Body paragraphs and tables only."]
        for child in document.element.body.iterchildren():
            if child.tag == qn("w:p"):
                paragraph = Paragraph(child, document)
                style = paragraph.style.name if paragraph.style is not None else ""
                heading = style.lower().startswith("heading") or style.lower() == "title"
                append(None, "heading" if heading else "paragraph", paragraph.text)
            elif child.tag == qn("w:tbl"):
                table = Table(child, document)
                append(None, "table", "\n".join("\t".join(cell.text for cell in row.cells) for row in table.rows))
    # hashlib.file_digest needs Python 3.11; the Linux core ships on 3.10.
    digest = hashlib.sha256()
    with path.open("rb") as source:
        for chunk in iter(lambda: source.read(1 << 20), b""):
            digest.update(chunk)
    metadata["sha256"] = digest.hexdigest()
    if not blocks:
        metadata["limitations"].append("No extractable text found; scanned pages may require OCR.")
    return {"ok": True, "metadata": metadata, "blocks": blocks, "text": "\n\n".join(parts)}


def parse_document(arguments, resolve_path):
    """Use the runtime's existing workspace path policy; downloads are ephemeral."""
    try:
        args = arguments if isinstance(arguments, dict) else {}
        sources = [args.get(key) for key in ("path", "file_path", "url") if args.get(key)]
        if len(sources) != 1 or not isinstance(sources[0], str):
            raise DocumentError("Provide exactly one of path, file_path or url")
        source = sources[0].strip()
        if args.get("url") or "://" in source:
            with tempfile.TemporaryDirectory(prefix="flops-document-parse-") as directory:
                target = Path(directory) / "document"
                _download(source, target)
                return _parse(target)
        return _parse(resolve_path(source))
    except DocumentError as exc:
        return {"ok": False, "error": str(exc)}
    except Exception as exc:
        return {"ok": False, "error": f"Document parse failed ({type(exc).__name__}); check file access and document integrity"}
