# document-parse

`local_document_parse` is a read-only executor tool. The product backend declares
its schema in `backend/agent/tools/tool_defs.py`, in `/tools/on_executor/basic`,
requiring `executor.document.parse`. The runtime advertises that capability and
routes the call from `RuntimeService._run_local_tool_task` to `parse_document`.
Older executors do not advertise it and must be updated before use.

Pass exactly one of `path`, `file_path` (alias), or `url`, plus the existing optional
`device_id`. Paths use the normal workspace resolver, including its outside-root
policy. HTTPS links (including signed COS links) are downloaded into a temporary
directory and deleted on success or failure. Redirects must stay HTTPS. Downloads
use a 30-second socket timeout and inputs are limited to 50 MiB. Format detection
uses content, so extensionless COS links work. No source document is modified.

Success returns `ok`, `metadata`, `blocks`, and `text`. Metadata contains `format`,
`title`, `page_count`, `sha256`, `offset_unit`, `page_numbering`, and `limitations`.
Each nonempty block has `page`, global zero-based `index`, `type`, `text`,
`char_start`, and `char_end`. Full text joins blocks with two LF characters; offsets
are zero-based, end-exclusive Unicode code points, not UTF-8 bytes or JavaScript
UTF-16 units. `text[char_start:char_end] == block.text` in Python. Anchors apply to
this extraction and source hash; edits or parser upgrades may change them.

PDF pages are one-based (including blank pages in the page count). PyMuPDF extracts
text regions in sorted reading order as `paragraph` blocks. No OCR or semantic PDF
heading/table recognition is performed. Complex columns may not follow intended
reading order. Password-protected PDFs are rejected.

DOCX body paragraphs and tables retain document order. Heading/Title styles yield
`heading`; tables use tabs between cells and LF between rows. Merged cells can
repeat text; nested tables, text boxes, headers, footers and tracked-change content
are not separately extracted. DOCX needs a layout engine to paginate: `page_count`
and every block's `page` are null, rather than using potentially stale cached page
counts. This MVP does not perform layout or write-back.

Install dependencies in the executor Python environment with
`python -m pip install -r python_core/requirements.txt`. Bundled runtimes collect
PyMuPDF and python-docx in `scripts/build-runtime.js`; update/rebuild the runtime
if missing. Errors return `ok: false` and a readable `error`, including installation
instructions when a parser is unavailable. Signed URLs are not echoed in errors.

Validation: `python -m unittest python_core.tests.test_document_parse -v` from
FlopsDesktop. Tests generate real two-page PDF and structured DOCX samples,
exercise the runtime dispatch, and mock only the network boundary for downloads.
