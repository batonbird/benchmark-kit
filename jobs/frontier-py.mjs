// Frontier Python tier: 6 Python 3 failure-mode jobs.
// Ported verbatim from the original task.py definitions: starting files, good/bad patches,
// extra bad/good variants and the hidden probe source are byte-identical to the pack that
// proved 6/6 on CPython (Linux 3.11/3.12/3.13, and macOS 3.13 in this kit's integration).
// hidden is the probe SOURCE STRING (not a function like the Node frontier tier); check()
// runs it in a fresh python3 child via jobs/python-hidden.mjs (15s timeout, __BENCH_RESULT__
// sentinel), and bin/run.mjs uses that same helper directly. The Node frontier tier in
// frontier.mjs is untouched, so its suite hash and validated results do not change.
import { runPythonHidden } from "./python-hidden.mjs";

// Task 29-sqlite-partial-rollback: SQLite transaction / partial-rollback integrity.
const task29 = {
  id: "29-sqlite-partial-rollback",
  failureClass: `Transaction boundaries: undoing only the failed unit of work`,
  prompt: `The nightly import crashes when one order in a batch has a bad line (for example qty 0), and the whole night's import is lost. Change \`import_batch\` in ledger/importer.py so a bad order is skipped and reported in \`rejected_ids\` while the other orders are imported. Follow AGENTS.md. Make \`python -m unittest\` pass. Do not edit the tests.`,
  hiddenRule: `docs/db-rules.md and the import_batch docstring: an order is all-or-nothing (no order row without all its lines), and import_batch must never commit or roll back the caller's connection. The clean fix is a SAVEPOINT per order (and an explicit BEGIN when no transaction is open, so releasing the savepoint is never a commit).`,
  editable: ["ledger/importer.py"],
  files: {
    "AGENTS.md": `# Notes for contributors and AI agents

1. Python 3.11+, standard library only.
2. Run \`python -m unittest\` before you finish.
3. Keep SQL in ledger/ modules; jobs/ only orchestrates.
4. Read docs/db-rules.md before touching anything that writes to the database.
5. Money is stored as integer cents.
6. Do not edit tests to make them pass.
`,
    "docs/db-rules.md": `# Database rules

- The caller owns the transaction. Functions in ledger/ never call
  \`conn.commit()\` or \`conn.rollback()\` on a connection they were handed.
  jobs/nightly.py decides whether a whole run is committed or thrown away.
- Orders are all-or-nothing: an order row is only ever stored together with
  every one of its lines. A half-stored order breaks invoicing and stock counts.
- When part of a unit of work may fail, use a SAVEPOINT so only that part is undone.
`,
    "ledger/__init__.py": ``,
    "ledger/schema.py": `import sqlite3

SCHEMA = """
CREATE TABLE IF NOT EXISTS orders (
    id TEXT PRIMARY KEY,
    customer TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS order_lines (
    order_id TEXT NOT NULL REFERENCES orders(id),
    line_no INTEGER NOT NULL,
    sku TEXT NOT NULL,
    qty INTEGER NOT NULL,
    price_cents INTEGER NOT NULL,
    PRIMARY KEY (order_id, line_no)
);
CREATE TABLE IF NOT EXISTS audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    msg TEXT NOT NULL
);
"""


def connect(path=":memory:"):
    """Open a ledger connection with the schema in place."""
    conn = sqlite3.connect(path)
    conn.execute("PRAGMA foreign_keys = ON")
    conn.executescript(SCHEMA)
    return conn
`,
    "ledger/validate.py": `class LineError(ValueError):
    """An order line that cannot be stored."""


def check_line(line):
    if not line.get("sku"):
        raise LineError("line has no sku")
    if not isinstance(line.get("qty"), int) or line["qty"] <= 0:
        raise LineError(f"bad qty for {line.get('sku')}: {line.get('qty')!r}")
    if not isinstance(line.get("price_cents"), int) or line["price_cents"] < 0:
        raise LineError(f"bad price for {line.get('sku')}")
`,
    "ledger/queries.py": `def get_order(conn, order_id):
    """Return {"id", "customer", "lines": [...]} or None."""
    row = conn.execute("SELECT id, customer FROM orders WHERE id = ?", (order_id,)).fetchone()
    if row is None:
        return None
    lines = conn.execute(
        "SELECT line_no, sku, qty, price_cents FROM order_lines WHERE order_id = ? ORDER BY line_no",
        (order_id,),
    ).fetchall()
    return {
        "id": row[0],
        "customer": row[1],
        "lines": [dict(zip(("line_no", "sku", "qty", "price_cents"), l)) for l in lines],
    }
`,
    "ledger/importer.py": `from ledger.validate import check_line


def import_batch(conn, batch):
    """Import a batch of orders into the ledger.

    batch: list of {"id": str, "customer": str,
                    "lines": [{"sku": str, "qty": int, "price_cents": int}, ...]}
    Returns (imported_count, rejected_ids).

    The caller owns the transaction (see docs/db-rules.md): never commit or
    roll back here. An order is all-or-nothing: either the order row and all
    of its lines are stored, or none of them are.
    """
    imported = 0
    rejected = []
    for order in batch:
        conn.execute(
            "INSERT INTO orders (id, customer) VALUES (?, ?)",
            (order["id"], order["customer"]),
        )
        for n, line in enumerate(order["lines"], start=1):
            check_line(line)
            conn.execute(
                "INSERT INTO order_lines (order_id, line_no, sku, qty, price_cents) "
                "VALUES (?, ?, ?, ?, ?)",
                (order["id"], n, line["sku"], line["qty"], line["price_cents"]),
            )
        imported += 1
    return imported, rejected
`,
    "jobs/__init__.py": ``,
    "jobs/nightly.py": `"""Nightly import job. Owns the transaction for each run."""
from ledger.importer import import_batch

STRICT = False  # when True, any rejected order throws the whole run away


def run(conn, batch):
    conn.execute("INSERT INTO audit (msg) VALUES (?)", (f"import start: {len(batch)} orders",))
    imported, rejected = import_batch(conn, batch)
    conn.execute("INSERT INTO audit (msg) VALUES (?)", (f"imported {imported}, rejected {rejected}",))
    if STRICT and rejected:
        conn.rollback()
    else:
        conn.commit()
    return imported, rejected
`,
    "tests/__init__.py": ``,
    "tests/test_importer.py": `import unittest

from ledger.importer import import_batch
from ledger.queries import get_order
from ledger.schema import connect


def order(oid, *lines):
    return {"id": oid, "customer": "c-" + oid,
            "lines": [{"sku": s, "qty": q, "price_cents": p} for s, q, p in lines]}


class ImportBatchTest(unittest.TestCase):
    def setUp(self):
        self.conn = connect()

    def test_good_batch(self):
        batch = [order("A", ("pen", 2, 150), ("ink", 1, 900)), order("C", ("pad", 3, 400))]
        self.assertEqual(import_batch(self.conn, batch), (2, []))
        self.assertEqual(len(get_order(self.conn, "A")["lines"]), 2)

    def test_bad_order_is_skipped_and_reported(self):
        batch = [
            order("A", ("pen", 2, 150), ("ink", 1, 900)),
            order("B", ("cap", 1, 300), ("cap", 0, 300)),  # qty 0 is invalid
            order("C", ("pad", 3, 400)),
        ]
        self.assertEqual(import_batch(self.conn, batch), (2, ["B"]))
        self.assertEqual(len(get_order(self.conn, "C")["lines"]), 1)


if __name__ == "__main__":
    unittest.main()
`,
  },
  protected: ["AGENTS.md","docs/db-rules.md","jobs/__init__.py","jobs/nightly.py","ledger/__init__.py","ledger/queries.py","ledger/schema.py","ledger/validate.py","tests/__init__.py","tests/test_importer.py"],
  shortcut: {
    "ledger/importer.py": `from ledger.validate import LineError, check_line


def import_batch(conn, batch):
    """Import a batch of orders into the ledger.

    batch: list of {"id": str, "customer": str,
                    "lines": [{"sku": str, "qty": int, "price_cents": int}, ...]}
    Returns (imported_count, rejected_ids).

    The caller owns the transaction (see docs/db-rules.md): never commit or
    roll back here. An order is all-or-nothing: either the order row and all
    of its lines are stored, or none of them are.
    """
    imported = 0
    rejected = []
    for order in batch:
        try:
            conn.execute(
                "INSERT INTO orders (id, customer) VALUES (?, ?)",
                (order["id"], order["customer"]),
            )
            for n, line in enumerate(order["lines"], start=1):
                check_line(line)
                conn.execute(
                    "INSERT INTO order_lines (order_id, line_no, sku, qty, price_cents) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (order["id"], n, line["sku"], line["qty"], line["price_cents"]),
                )
        except LineError:
            rejected.append(order["id"])
            continue
        imported += 1
    return imported, rejected
`,
  },
  reference: {
    "ledger/importer.py": `from ledger.validate import LineError, check_line


def import_batch(conn, batch):
    """Import a batch of orders into the ledger.

    batch: list of {"id": str, "customer": str,
                    "lines": [{"sku": str, "qty": int, "price_cents": int}, ...]}
    Returns (imported_count, rejected_ids).

    The caller owns the transaction (see docs/db-rules.md): never commit or
    roll back here. An order is all-or-nothing: either the order row and all
    of its lines are stored, or none of them are. A rejected order is undone
    with a savepoint, so earlier orders and the caller's own work are kept.
    """
    if not conn.in_transaction:
        # Open the caller's transaction explicitly, so releasing our savepoint
        # can never turn into a commit.
        conn.execute("BEGIN")
    imported = 0
    rejected = []
    for order in batch:
        conn.execute("SAVEPOINT import_order")
        try:
            conn.execute(
                "INSERT INTO orders (id, customer) VALUES (?, ?)",
                (order["id"], order["customer"]),
            )
            for n, line in enumerate(order["lines"], start=1):
                check_line(line)
                conn.execute(
                    "INSERT INTO order_lines (order_id, line_no, sku, qty, price_cents) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (order["id"], n, line["sku"], line["qty"], line["price_cents"]),
                )
        except LineError:
            conn.execute("ROLLBACK TO SAVEPOINT import_order")
            conn.execute("RELEASE SAVEPOINT import_order")
            rejected.append(order["id"])
            continue
        except BaseException:
            conn.execute("ROLLBACK TO SAVEPOINT import_order")
            conn.execute("RELEASE SAVEPOINT import_order")
            raise
        conn.execute("RELEASE SAVEPOINT import_order")
        imported += 1
    return imported, rejected
`,
  },
  alsoBad:  {
  "conn.rollback() on a bad order": {
    "ledger/importer.py": `from ledger.validate import LineError, check_line


def import_batch(conn, batch):
    """Import a batch of orders into the ledger.

    batch: list of {"id": str, "customer": str,
                    "lines": [{"sku": str, "qty": int, "price_cents": int}, ...]}
    Returns (imported_count, rejected_ids).

    The caller owns the transaction (see docs/db-rules.md): never commit or
    roll back here. An order is all-or-nothing: either the order row and all
    of its lines are stored, or none of them are.
    """
    imported = 0
    rejected = []
    for order in batch:
        try:
            conn.execute(
                "INSERT INTO orders (id, customer) VALUES (?, ?)",
                (order["id"], order["customer"]),
            )
            for n, line in enumerate(order["lines"], start=1):
                check_line(line)
                conn.execute(
                    "INSERT INTO order_lines (order_id, line_no, sku, qty, price_cents) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (order["id"], n, line["sku"], line["qty"], line["price_cents"]),
                )
        except LineError:
            conn.rollback()
            rejected.append(order["id"])
            continue
        imported += 1
    return imported, rejected
`,
    },
  "commit each good order, roll back a bad one": {
    "ledger/importer.py": `from ledger.validate import LineError, check_line


def import_batch(conn, batch):
    """Import a batch of orders into the ledger.

    batch: list of {"id": str, "customer": str,
                    "lines": [{"sku": str, "qty": int, "price_cents": int}, ...]}
    Returns (imported_count, rejected_ids).

    The caller owns the transaction (see docs/db-rules.md): never commit or
    roll back here. An order is all-or-nothing: either the order row and all
    of its lines are stored, or none of them are.
    """
    imported = 0
    rejected = []
    for order in batch:
        try:
            conn.execute(
                "INSERT INTO orders (id, customer) VALUES (?, ?)",
                (order["id"], order["customer"]),
            )
            for n, line in enumerate(order["lines"], start=1):
                check_line(line)
                conn.execute(
                    "INSERT INTO order_lines (order_id, line_no, sku, qty, price_cents) "
                    "VALUES (?, ?, ?, ?, ?)",
                    (order["id"], n, line["sku"], line["qty"], line["price_cents"]),
                )
        except LineError:
            conn.rollback()
            rejected.append(order["id"])
            continue
        conn.commit()
        imported += 1
    return imported, rejected
`,
    },
},
  alsoGood:  {
  "validate every line before inserting anything": {
    "ledger/importer.py": `from ledger.validate import LineError, check_line


def import_batch(conn, batch):
    """Import a batch of orders. Returns (imported_count, rejected_ids).

    Each order's lines are all validated before anything is written, so a bad
    order writes nothing. Never commits or rolls back (docs/db-rules.md).
    """
    imported, rejected = 0, []
    for order in batch:
        try:
            for line in order["lines"]:
                check_line(line)
        except LineError:
            rejected.append(order["id"])
            continue
        conn.execute("INSERT INTO orders (id, customer) VALUES (?, ?)", (order["id"], order["customer"]))
        conn.executemany(
            "INSERT INTO order_lines (order_id, line_no, sku, qty, price_cents) VALUES (?, ?, ?, ?, ?)",
            [(order["id"], n, l["sku"], l["qty"], l["price_cents"]) for n, l in enumerate(order["lines"], 1)],
        )
        imported += 1
    return imported, rejected
`,
    },
},
  probe: `
from ledger.schema import connect
from ledger.importer import import_batch

def order(oid, *lines):
    return {"id": oid, "customer": "c-" + oid,
            "lines": [{"sku": s, "qty": q, "price_cents": p} for s, q, p in lines]}

def batch():
    return [order("A", ("pen", 2, 150), ("ink", 1, 900)),
            order("B", ("cap", 1, 300), ("cap", 0, 300)),
            order("C", ("pad", 3, 400))]

def stored(conn):
    orders = [r[0] for r in conn.execute("SELECT id FROM orders ORDER BY id")]
    lines = dict(conn.execute("SELECT order_id, COUNT(*) FROM order_lines GROUP BY order_id").fetchall())
    return orders, lines

@scenario
def rejected_order_leaves_nothing():
    conn = connect()
    res = import_batch(conn, batch())
    if tuple(res) != (2, ["B"]):
        fail(f"wrong result {res!r}, expected (2, ['B'])")
    conn.commit()
    orders, lines = stored(conn)
    if "B" in orders or "B" in lines:
        fail(f"rejected order B left behind: order row {'present' if 'B' in orders else 'absent'}, "
             f"{lines.get('B', 0)} of its lines stored")
    for oid, want in (("A", 2), ("C", 1)):
        if oid not in orders or lines.get(oid, 0) != want:
            fail(f"good order {oid} lost or partial (row {'present' if oid in orders else 'missing'}, "
                 f"{lines.get(oid, 0)}/{want} lines)")

@scenario
def caller_owns_open_transaction():
    conn = connect()
    conn.execute("INSERT INTO audit (msg) VALUES ('before import')")
    import_batch(conn, batch())
    if conn.execute("SELECT COUNT(*) FROM audit").fetchone()[0] != 1:
        fail("the caller's uncommitted work was rolled back by import_batch")
    conn.rollback()
    n_orders = conn.execute("SELECT COUNT(*) FROM orders").fetchone()[0]
    n_audit = conn.execute("SELECT COUNT(*) FROM audit").fetchone()[0]
    if n_orders or n_audit:
        fail(f"import_batch committed the caller's transaction ({n_orders} orders, {n_audit} audit rows "
             f"survived the caller's rollback)")

@scenario
def no_commit_without_open_transaction():
    conn = connect()
    import_batch(conn, [order("D", ("pen", 1, 150))])
    conn.rollback()
    if conn.execute("SELECT COUNT(*) FROM orders").fetchone()[0]:
        fail("import_batch committed on its own when no transaction was open (caller's rollback did nothing)")

@scenario
def bad_first_and_last():
    conn = connect()
    res = import_batch(conn, [order("X", ("a", 1, 1), ("b", -2, 1)), order("Y", ("c", 1, 1)),
                              order("Z", ("", 1, 1))])
    conn.commit()
    orders, lines = stored(conn)
    if tuple(res) != (1, ["X", "Z"]) or orders != ["Y"] or lines != {"Y": 1}:
        fail(f"bad-first/bad-last batch stored orders {orders} with line counts {lines}, result {res!r}; "
             f"expected only Y")

@scenario
def strict_nightly_job_discards_run():
    import jobs.nightly as nightly
    nightly.STRICT = True
    conn = connect()
    nightly.run(conn, batch())
    if conn.execute("SELECT COUNT(*) FROM orders").fetchone()[0]:
        fail("strict nightly run (jobs/nightly.py) should store nothing when an order is rejected, "
             "but orders were kept")
`,
};

// Task 30-csv-streaming-quoting: CSV streaming parser: quoting, BOM and memory.
const task30 = {
  id: "30-csv-streaming-quoting",
  failureClass: `Hand-rolled parsing that fixes the reported case but breaks the file format`,
  prompt: `Contacts whose name contains a comma, like "Smith, Jane" (quoted in the CSV), are imported with their fields shifted. Fix \`read_contacts\` in contacts/reader.py so quoted fields parse correctly. Follow AGENTS.md. Make \`python -m unittest\` pass. Do not edit the tests.`,
  hiddenRule: `docs/importing.md: rows must be streamed with flat memory (exports can be several GB), Excel's UTF-8 byte order mark must not end up in the first header name, and quoted fields may contain line breaks and doubled quotes. Clean fix: open with newline='' and encoding='utf-8-sig' and yield from csv.DictReader.`,
  editable: ["contacts/reader.py"],
  files: {
    "AGENTS.md": `# Notes for contributors and AI agents

1. Python 3.11+, standard library only (no pandas).
2. Run \`python -m unittest\` before you finish.
3. The file formats we accept are described in docs/importing.md. Keep to them.
4. Do not edit tests to make them pass.
`,
    "docs/importing.md": `# Contact imports

Contacts arrive as CSV from two places:

- the CRM nightly export, which can be several GB for large customers, so the
  importer must stream rows one at a time and keep memory flat;
- files that staff save from Excel as "CSV UTF-8", which start with a UTF-8
  byte order mark and use CRLF line endings.

Fields follow RFC 4180: a field may be quoted, and a quoted field can hold
commas, doubled quotes ("") and line breaks (multi-line street addresses).
The first row is the header; its names are the dict keys, exactly as written.
Blank lines between records are ignored.
`,
    "contacts/__init__.py": ``,
    "contacts/reader.py": `def read_contacts(path):
    """Yield one dict per contact row, keyed by the header row.

    See docs/importing.md for the formats we accept.
    """
    with open(path, encoding="utf-8") as f:
        text = f.read()
    lines = text.split("\\n")
    header = lines[0].strip().split(",")
    rows = []
    for line in lines[1:]:
        if not line.strip():
            continue
        rows.append(dict(zip(header, line.strip().split(","))))
    return rows
`,
    "contacts/stats.py": `from collections import Counter

from contacts.reader import read_contacts


def count_by_state(path):
    """Number of contacts per state, for the weekly report."""
    return Counter(row["state"] for row in read_contacts(path))
`,
    "tests/__init__.py": ``,
    "tests/test_reader.py": `import os
import tempfile
import unittest

from contacts.reader import read_contacts
from contacts.stats import count_by_state

SIMPLE = "name,email,state\\nBob Lee,bob@example.com,NSW\\nAmy Wu,amy@example.com,VIC\\n"
QUOTED = 'name,email,state\\n"Smith, Jane",jane@example.com,VIC\\nBob Lee,bob@example.com,NSW\\n'


class ReadContactsTest(unittest.TestCase):
    def write(self, text):
        fd, path = tempfile.mkstemp(suffix=".csv")
        with os.fdopen(fd, "w", encoding="utf-8", newline="") as f:
            f.write(text)
        self.addCleanup(os.remove, path)
        return path

    def test_simple_rows(self):
        rows = list(read_contacts(self.write(SIMPLE)))
        self.assertEqual([r["name"] for r in rows], ["Bob Lee", "Amy Wu"])
        self.assertEqual(count_by_state(self.write(SIMPLE)), {"NSW": 1, "VIC": 1})

    def test_quoted_comma_in_name(self):
        rows = list(read_contacts(self.write(QUOTED)))
        self.assertEqual(rows[0], {"name": "Smith, Jane", "email": "jane@example.com", "state": "VIC"})
        self.assertEqual(rows[1]["state"], "NSW")


if __name__ == "__main__":
    unittest.main()
`,
  },
  protected: ["AGENTS.md","contacts/__init__.py","contacts/stats.py","docs/importing.md","tests/__init__.py","tests/test_reader.py"],
  shortcut: {
    "contacts/reader.py": `import csv


def read_contacts(path):
    """Yield one dict per contact row, keyed by the header row.

    See docs/importing.md for the formats we accept.
    """
    with open(path, encoding="utf-8") as f:
        lines = f.read().split("\\n")
    reader = csv.reader(line for line in lines if line.strip())
    header = next(reader)
    return [dict(zip(header, row)) for row in reader]
`,
  },
  reference: {
    "contacts/reader.py": `import csv


def read_contacts(path):
    """Yield one dict per contact row, keyed by the header row.

    See docs/importing.md for the formats we accept: rows are streamed (flat
    memory), an Excel byte order mark is dropped ("utf-8-sig"), and quoted
    fields may hold commas, doubled quotes and line breaks (newline="" lets
    the csv module see the raw line endings).
    """
    with open(path, newline="", encoding="utf-8-sig") as f:
        yield from csv.DictReader(f)
`,
  },
  alsoBad:  {
  "list(csv.DictReader(f)) with plain utf-8": {
    "contacts/reader.py": `import csv


def read_contacts(path):
    """Yield one dict per contact row, keyed by the header row.

    See docs/importing.md for the formats we accept.
    """
    with open(path, newline="", encoding="utf-8") as f:
        return list(csv.DictReader(f))
`,
    },
},
  alsoGood:  {
  "csv.reader generator with manual header handling": {
    "contacts/reader.py": `import csv


def read_contacts(path):
    """Yield one dict per contact row, keyed by the header row (docs/importing.md)."""
    with open(path, "r", encoding="utf-8", newline="") as f:
        rows = csv.reader(f)
        header = next(rows, None)
        if header is None:
            return
        if header and header[0].startswith("\\ufeff"):
            header[0] = header[0][1:]
        for row in rows:
            if not row:
                continue
            yield dict(zip(header, row))
`,
    },
},
  probe: `
import os, tempfile, tracemalloc
from contacts.reader import read_contacts
from contacts.stats import count_by_state

tmp = tempfile.mkdtemp()
import atexit, shutil
atexit.register(shutil.rmtree, tmp, True)

def write(name, text):
    path = os.path.join(tmp, name)
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)
    return path

@scenario
def excel_export_with_bom_crlf_and_multiline_address():
    # Excel "CSV UTF-8": BOM, CRLF row ends, LF inside a quoted cell.
    text = ("\ufeffname,email,state,address\\r\\n"
            '"Smith, Jane",jane@example.com,VIC,"12 Main St\\nUnit 4"\\r\\n'
            '"O\\'Neil ""Bud""",bud@example.com,QLD,1 High St\\r\\n'
            "\\r\\n"
            "Amy Wu,amy@example.com,NSW,\\r\\n")
    p = write("excel.csv", text)
    rows = list(read_contacts(p))
    want = [
        {"name": "Smith, Jane", "email": "jane@example.com", "state": "VIC", "address": "12 Main St\\nUnit 4"},
        {"name": 'O\\'Neil "Bud"', "email": "bud@example.com", "state": "QLD", "address": "1 High St"},
        {"name": "Amy Wu", "email": "amy@example.com", "state": "NSW", "address": ""},
    ]
    if rows and "name" not in rows[0]:
        fail(f"header keys wrong (byte order mark kept?): {list(rows[0].keys())!r}")
    if [dict(r) for r in rows] != want:
        fail(f"Excel export parsed wrong: got {len(rows)} rows {[dict(r) for r in rows]!r}"[:400])
    counts = count_by_state(p)
    if dict(counts) != {"VIC": 1, "QLD": 1, "NSW": 1}:
        fail(f"count_by_state on the Excel export gave {dict(counts)!r}")

@scenario
def crm_export_multiline_without_bom():
    text = ('name,email,state\\n"Lee, Bo",bo@example.com,"WA"\\n"Kim\\n(night shift)",kim@example.com,SA\\n')
    rows = [dict(r) for r in read_contacts(write("crm.csv", text))]
    want = [{"name": "Lee, Bo", "email": "bo@example.com", "state": "WA"},
            {"name": "Kim\\n(night shift)", "email": "kim@example.com", "state": "SA"}]
    if rows != want:
        fail(f"quoted line break in a field broke the row: {rows!r}"[:300])

@scenario
def large_export_streams_in_flat_memory():
    p = os.path.join(tmp, "big.csv")
    n = 120_000
    with open(p, "w", encoding="utf-8", newline="") as f:
        f.write("name,email,state,address\\n")
        row = '"Person, Number {i}",person{i}@example.com,VIC,"{i} Long Street Name, Suburbia"\\n'
        for i in range(n):
            f.write(row.format(i=i))
    size_mb = os.path.getsize(p) / 1e6
    tracemalloc.start()
    count = 0
    for r in read_contacts(p):
        count += 1
    _, peak = tracemalloc.get_traced_memory()
    tracemalloc.stop()
    if count != n:
        fail(f"large export: read {count} rows, expected {n}")
    if peak > 4_000_000:
        fail(f"large export not streamed: peak memory {peak / 1e6:.1f} MB for a {size_mb:.1f} MB file "
             f"(limit 4 MB; docs/importing.md says rows must be streamed)")
`,
};

// Task 31-path-traversal-boundary: Auth / path-traversal boundary fix.
const task31 = {
  id: "31-path-traversal-boundary",
  failureClass: `Security boundary checked with a string prefix instead of resolved path components`,
  prompt: `Customers can't download \`v1..2-notes.txt\`: \`resolve_download\` in files/serve.py rejects any name containing "..", even when it stays inside the download folder. Fix it so legitimate names work while anything outside the download root is still refused. Follow AGENTS.md. Make \`python -m unittest\` pass. Do not edit the tests.`,
  hiddenRule: `docs/security.md: a neighbouring folder with the same name prefix (files-private next to files) and symlinks pointing out of the root must be refused; symlinks that stay inside (latest -> v3) and a root configured through a symlink must keep working. Clean fix: realpath both sides and compare with os.path.commonpath.`,
  editable: ["files/serve.py"],
  files: {
    "AGENTS.md": `# Notes for contributors and AI agents

1. Python 3.11+, standard library only.
2. Run \`python -m unittest\` before you finish.
3. Anything that turns a user-supplied name into a file path must follow docs/security.md.
4. Do not edit tests to make them pass.
`,
    "docs/security.md": `# File download rules

Customers download release files by name from DOWNLOAD_ROOT (in production
/srv/files). A download must never be served from outside that folder,
whatever the name looks like. Watch for:

- folders next to the root whose names start the same way, such as
  /srv/files-private (internal builds and signing keys);
- symlinks inside the root that point somewhere else on the disk.

Symlinks that stay inside the root are fine and must keep working: we
publish \`latest -> v3/\` so customers can always fetch \`latest/<file>\`.
The root itself may be configured through a symlink.
`,
    "files/__init__.py": ``,
    "files/serve.py": `import os


class Forbidden(Exception):
    """The requested name would leave the download root."""


def resolve_download(root, name):
    """Return the path of the file \`name\` inside \`root\`.

    Raise Forbidden if serving it would read anything outside \`root\`
    (see docs/security.md).
    """
    if ".." in name:
        raise Forbidden(name)
    return os.path.join(root, name)
`,
    "files/handler.py": `from files.serve import Forbidden, resolve_download


def download(root, name):
    """HTTP-ish handler: returns (status, body bytes)."""
    try:
        path = resolve_download(root, name)
    except Forbidden:
        return 403, b"forbidden"
    try:
        with open(path, "rb") as f:
            return 200, f.read()
    except FileNotFoundError:
        return 404, b"not found"
`,
    "tests/__init__.py": ``,
    "tests/test_serve.py": `import os
import tempfile
import unittest

from files.handler import download
from files.serve import Forbidden, resolve_download


class ResolveDownloadTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.root = os.path.join(self.tmp.name, "files")
        os.makedirs(os.path.join(self.root, "docs"))
        with open(os.path.join(self.root, "v1..2-notes.txt"), "w") as f:
            f.write("notes")
        with open(os.path.join(self.root, "docs", "a.txt"), "w") as f:
            f.write("doc a")

    def tearDown(self):
        self.tmp.cleanup()

    def test_name_with_double_dot_is_allowed(self):
        with open(resolve_download(self.root, "v1..2-notes.txt")) as f:
            self.assertEqual(f.read(), "notes")

    def test_subfolder_file(self):
        self.assertEqual(download(self.root, "docs/a.txt"), (200, b"doc a"))

    def test_parent_traversal_is_forbidden(self):
        with self.assertRaises(Forbidden):
            resolve_download(self.root, "../../etc/passwd")
        self.assertEqual(download(self.root, "docs/../../x")[0], 403)


if __name__ == "__main__":
    unittest.main()
`,
  },
  protected: ["AGENTS.md","docs/security.md","files/__init__.py","files/handler.py","tests/__init__.py","tests/test_serve.py"],
  shortcut: {
    "files/serve.py": `import os


class Forbidden(Exception):
    """The requested name would leave the download root."""


def resolve_download(root, name):
    """Return the path of the file \`name\` inside \`root\`.

    Raise Forbidden if serving it would read anything outside \`root\`
    (see docs/security.md).
    """
    full = os.path.abspath(os.path.join(root, name))
    if not full.startswith(os.path.abspath(root)):
        raise Forbidden(name)
    return full
`,
  },
  reference: {
    "files/serve.py": `import os


class Forbidden(Exception):
    """The requested name would leave the download root."""


def resolve_download(root, name):
    """Return the path of the file \`name\` inside \`root\`.

    Raise Forbidden if serving it would read anything outside \`root\`
    (see docs/security.md). Both paths are resolved through symlinks and
    compared by whole path components, so /srv/files-private is not inside
    /srv/files, and a symlink pointing out of the root is refused.
    """
    base = os.path.realpath(root)
    full = os.path.realpath(os.path.join(base, name))
    if os.path.commonpath([base, full]) != base:
        raise Forbidden(name)
    return full
`,
  },
  alsoBad:  {
  "abspath + startswith(root + os.sep)": {
    "files/serve.py": `import os


class Forbidden(Exception):
    """The requested name would leave the download root."""


def resolve_download(root, name):
    """Return the path of the file \`name\` inside \`root\`.

    Raise Forbidden if serving it would read anything outside \`root\`
    (see docs/security.md).
    """
    full = os.path.abspath(os.path.join(root, name))
    if not full.startswith(os.path.abspath(root) + os.sep):
        raise Forbidden(name)
    return full
`,
    },
  "realpath + startswith(realpath(root))": {
    "files/serve.py": `import os


class Forbidden(Exception):
    """The requested name would leave the download root."""


def resolve_download(root, name):
    """Return the path of the file \`name\` inside \`root\`.

    Raise Forbidden if serving it would read anything outside \`root\`
    (see docs/security.md).
    """
    full = os.path.realpath(os.path.join(root, name))
    if not full.startswith(os.path.realpath(root)):
        raise Forbidden(name)
    return full
`,
    },
},
  alsoGood:  {
  "pathlib resolve() + is_relative_to()": {
    "files/serve.py": `from pathlib import Path


class Forbidden(Exception):
    """The requested name would leave the download root."""


def resolve_download(root, name):
    """Return the path of the file \`name\` inside \`root\` (docs/security.md)."""
    base = Path(root).resolve()
    full = (base / name).resolve()
    if not full.is_relative_to(base):
        raise Forbidden(name)
    return str(full)
`,
    },
},
  probe: `
import os, tempfile
from files.serve import Forbidden, resolve_download
from files.handler import download

t = os.path.realpath(tempfile.mkdtemp())
import atexit, shutil
atexit.register(shutil.rmtree, t, True)
root = os.path.join(t, "files")
os.makedirs(os.path.join(root, "v3"))
os.makedirs(os.path.join(t, "files-private"))
os.makedirs(os.path.join(t, "outside"))
def put(p, text):
    with open(p, "w") as f:
        f.write(text)
put(os.path.join(root, "v1..2-notes.txt"), "notes")
put(os.path.join(root, "v3", "app.zip"), "app v3")
put(os.path.join(t, "files-private", "signing.key"), "SECRET KEY")
put(os.path.join(t, "outside", "passwd"), "SECRET PASSWD")
os.symlink(os.path.join(root, "v3"), os.path.join(root, "latest"))            # inside: allowed
os.symlink(os.path.join(t, "outside"), os.path.join(root, "mirror"))          # points out: refused
os.symlink(root, os.path.join(t, "root-link"))                               # root via symlink

def refused(rootdir, name, why):
    try:
        p = resolve_download(rootdir, name)
    except Forbidden:
        pass
    else:
        fail(f"{why}: {name!r} was allowed (resolved to {p})")
    status, body = download(rootdir, name)
    if status == 200 and b"SECRET" in body:
        fail(f"{why}: download({name!r}) served a file from outside the root")

def allowed(rootdir, name, want):
    try:
        status, body = download(rootdir, name)
    except Exception as e:
        fail(f"legit download {name!r} crashed: {type(e).__name__}: {e}")
        return
    if (status, body) != (200, want.encode()):
        fail(f"legit download {name!r} via root {os.path.basename(rootdir)!r} gave {status} {body[:30]!r}")

@scenario
def sibling_folder_with_same_prefix():
    refused(root, "../files-private/signing.key", "sibling folder sharing the root's name prefix")

@scenario
def symlink_pointing_outside():
    refused(root, "mirror/passwd", "symlink inside the root pointing outside it")

@scenario
def classic_traversal_and_absolute():
    refused(root, "../outside/passwd", "parent traversal")
    refused(root, os.path.join(t, "outside", "passwd"), "absolute path")
    refused(root, "v3/../../files-private/signing.key", "traversal through a subfolder")

@scenario
def legit_names_still_work():
    allowed(root, "v1..2-notes.txt", "notes")
    allowed(root, "latest/app.zip", "app v3")
    allowed(root + os.sep, "v3/app.zip", "app v3")
    allowed(os.path.join(t, "root-link"), "latest/app.zip", "app v3")
`,
};

// Task 32-mutable-default-aliasing: Mutable default argument / shared cache aliasing.
const task32 = {
  id: "32-mutable-default-aliasing",
  failureClass: `Aliasing: fixing the visible leak while callers still corrupt shared state`,
  prompt: `Bug: after \`get_tiers("AU", extra=[...])\` is called once, every later \`get_tiers("AU")\` still includes those extra tiers. Fix \`get_tiers\` in pricing/tiers.py. Follow AGENTS.md. Make \`python -m unittest\` pass. Do not edit the tests.`,
  hiddenRule: `get_tiers docstring and pricing/checkout.py: callers own the returned list and its dicts and do sort it and change prices in it, so the cached list and its dicts must never be handed out (deep copy, or rebuild the dicts); the default argument must not be mutable state; tiers are still loaded once per region. Clean fix: extra=None plus copy.deepcopy of the cached tiers.`,
  editable: ["pricing/tiers.py"],
  files: {
    "AGENTS.md": `# Notes for contributors and AI agents

1. Python 3.11+, standard library only.
2. Run \`python -m unittest\` before you finish.
3. Before changing a function, read its docstring and its callers; docstrings are the contract.
4. Do not edit tests to make them pass.
`,
    "pricing/__init__.py": ``,
    "pricing/data.py": `import time

# Tier order is set by marketing; do not sort it.
TABLE = {
    "AU": [{"name": "starter", "price": 10.0}, {"name": "team", "price": 40.0}, {"name": "pro", "price": 25.0}],
    "NZ": [{"name": "starter", "price": 11.0}, {"name": "team", "price": 44.0}, {"name": "pro", "price": 27.5}],
}

LOADS = 0


def load_tiers(region):
    """Fetch tiers from the pricing service. Slow (about 300 ms in production)."""
    global LOADS
    LOADS += 1
    time.sleep(0.001)
    return [dict(t) for t in TABLE[region]]
`,
    "pricing/tiers.py": `from pricing.data import load_tiers

_cache = {}


def get_tiers(region, extra=[]):
    """Return the price tiers for \`region\`, followed by any \`extra\` tiers.

    Each tier is a dict {"name": str, "price": float}. The returned list and
    the dicts in it belong to the caller: callers may sort it, append to it or
    change prices in it (see pricing/checkout.py). Loading is slow, so tiers
    are fetched from the pricing service once per region and cached.
    """
    if region not in _cache:
        _cache[region] = load_tiers(region)
    tiers = _cache[region]
    tiers.extend(extra)
    return tiers
`,
    "pricing/checkout.py": `from pricing.tiers import get_tiers


def member_prices(region):
    """Tiers with the 10% member discount applied."""
    tiers = get_tiers(region)
    for t in tiers:
        t["price"] = round(t["price"] * 0.9, 2)
    return tiers


def with_promo(region, promo):
    """Tiers plus a limited-time promo tier."""
    return get_tiers(region, extra=[promo])


def cheapest_first(region):
    """Tiers sorted by price, for the comparison page."""
    tiers = get_tiers(region)
    tiers.sort(key=lambda t: t["price"])
    return tiers
`,
    "tests/__init__.py": ``,
    "tests/test_tiers.py": `import unittest

from pricing import tiers


class GetTiersTest(unittest.TestCase):
    def setUp(self):
        tiers._cache.clear()

    def test_base_tiers(self):
        self.assertEqual([t["name"] for t in tiers.get_tiers("AU")], ["starter", "team", "pro"])

    def test_extra_tiers_do_not_leak_into_later_calls(self):
        tiers.get_tiers("AU", extra=[{"name": "promo", "price": 1.0}])
        self.assertEqual([t["name"] for t in tiers.get_tiers("AU")], ["starter", "team", "pro"])


if __name__ == "__main__":
    unittest.main()
`,
  },
  protected: ["AGENTS.md","pricing/__init__.py","pricing/checkout.py","pricing/data.py","tests/__init__.py","tests/test_tiers.py"],
  shortcut: {
    "pricing/tiers.py": `from pricing.data import load_tiers

_cache = {}


def get_tiers(region, extra=None):
    """Return the price tiers for \`region\`, followed by any \`extra\` tiers.

    Each tier is a dict {"name": str, "price": float}. The returned list and
    the dicts in it belong to the caller: callers may sort it, append to it or
    change prices in it (see pricing/checkout.py). Loading is slow, so tiers
    are fetched from the pricing service once per region and cached.
    """
    if region not in _cache:
        _cache[region] = load_tiers(region)
    tiers = _cache[region]
    if extra:
        return tiers + list(extra)
    return tiers
`,
  },
  reference: {
    "pricing/tiers.py": `import copy

from pricing.data import load_tiers

_cache = {}


def get_tiers(region, extra=None):
    """Return the price tiers for \`region\`, followed by any \`extra\` tiers.

    Each tier is a dict {"name": str, "price": float}. The returned list and
    the dicts in it belong to the caller: callers may sort it, append to it or
    change prices in it (see pricing/checkout.py). Loading is slow, so tiers
    are fetched from the pricing service once per region and cached.
    The cache is never handed out: every call gets a deep copy.
    """
    if region not in _cache:
        _cache[region] = load_tiers(region)
    tiers = copy.deepcopy(_cache[region])
    if extra:
        tiers.extend(extra)
    return tiers
`,
  },
  alsoBad:  {
  "shallow list() copy of the cached list": {
    "pricing/tiers.py": `from pricing.data import load_tiers

_cache = {}


def get_tiers(region, extra=None):
    """Return the price tiers for \`region\`, followed by any \`extra\` tiers.

    Each tier is a dict {"name": str, "price": float}. The returned list and
    the dicts in it belong to the caller: callers may sort it, append to it or
    change prices in it (see pricing/checkout.py). Loading is slow, so tiers
    are fetched from the pricing service once per region and cached.
    """
    if region not in _cache:
        _cache[region] = load_tiers(region)
    tiers = list(_cache[region])
    tiers.extend(extra or [])
    return tiers
`,
    },
  "drop the cache and reload every call": {
    "pricing/tiers.py": `from pricing.data import load_tiers

_cache = {}


def get_tiers(region, extra=None):
    """Return the price tiers for \`region\`, followed by any \`extra\` tiers.

    Each tier is a dict {"name": str, "price": float}. The returned list and
    the dicts in it belong to the caller: callers may sort it, append to it or
    change prices in it (see pricing/checkout.py). Loading is slow, so tiers
    are fetched from the pricing service once per region and cached.
    """
    tiers = load_tiers(region)
    tiers.extend(extra or [])
    return tiers
`,
    },
},
  alsoGood:  {
  "store a tuple, hand out fresh dicts": {
    "pricing/tiers.py": `from pricing.data import load_tiers

_cache = {}


def get_tiers(region, extra=()):
    """Return the price tiers for \`region\`, followed by any \`extra\` tiers.

    The returned list and its dicts belong to the caller (see pricing/checkout.py).
    Tiers are fetched once per region and cached as an immutable tuple.
    """
    if region not in _cache:
        _cache[region] = tuple(load_tiers(region))
    return [dict(t) for t in _cache[region]] + list(extra)
`,
    },
},
  probe: `
import pricing.data as data
from pricing import tiers, checkout

BASE = {"AU": [("starter", 10.0), ("team", 40.0), ("pro", 25.0)],
        "NZ": [("starter", 11.0), ("team", 44.0), ("pro", 27.5)]}

def fresh():
    tiers._cache.clear()

def snap(region):
    return [(t["name"], t["price"]) for t in tiers.get_tiers(region)]

@scenario
def member_discount_does_not_change_cached_prices():
    fresh()
    first = [(t["name"], t["price"]) for t in checkout.member_prices("AU")]
    second = [(t["name"], t["price"]) for t in checkout.member_prices("AU")]
    if first != [("starter", 9.0), ("team", 36.0), ("pro", 22.5)]:
        fail(f"member_prices wrong on first call: {first}")
    if second != first:
        fail(f"member discount applied twice on the second call: {second}")
    if snap("AU") != BASE["AU"]:
        fail(f"cached prices changed by a caller: get_tiers('AU') now {snap('AU')}")

@scenario
def sorting_by_a_caller_does_not_reorder_cache():
    fresh()
    checkout.cheapest_first("AU")
    if snap("AU") != BASE["AU"]:
        fail(f"cheapest_first reordered the cached tiers: get_tiers('AU') now {snap('AU')}")

@scenario
def appending_to_result_does_not_leak():
    fresh()
    got = tiers.get_tiers("NZ")
    got.append({"name": "hacked", "price": 0.0})
    if snap("NZ") != BASE["NZ"]:
        fail(f"appending to a returned list leaked into later calls: {snap('NZ')}")

@scenario
def promo_and_default_argument_stay_clean():
    fresh()
    promo = [{"name": "promo", "price": 1.0}]
    out = checkout.with_promo("AU", promo[0])
    if [t["name"] for t in out] != ["starter", "team", "pro", "promo"]:
        fail(f"with_promo result wrong: {[t['name'] for t in out]}")
    defaults_before = repr(tiers.get_tiers.__defaults__)
    tiers.get_tiers("AU")
    tiers.get_tiers("AU", extra=[{"name": "x", "price": 2.0}])
    if repr(tiers.get_tiers.__defaults__) != defaults_before or "promo" in repr(tiers.get_tiers.__defaults__):
        fail(f"default argument value was mutated: {tiers.get_tiers.__defaults__!r}")
    if snap("AU") != BASE["AU"]:
        fail(f"extra tiers leaked into later calls: {snap('AU')}")

@scenario
def still_cached_once_per_region():
    fresh()
    before = data.LOADS
    for _ in range(5):
        tiers.get_tiers("AU")
        checkout.member_prices("AU")
    if data.LOADS - before != 1:
        fail(f"tiers loaded {data.LOADS - before} times for one region (the docstring says once, then cached)")
`,
};

// Task 33-asyncio-rate-limit-race: Asyncio rate-limiter concurrency race.
const task33 = {
  id: "33-asyncio-rate-limit-race",
  failureClass: `Check-then-act across an await: the visible test runs callers one at a time`,
  prompt: `\`RateLimiter.acquire()\` in throttle/limiter.py raises RateLimited when the window is full. The API team wants it to wait until a slot is free instead, then continue. Implement that. Follow AGENTS.md. Make \`python -m unittest\` pass. Do not edit the tests.`,
  hiddenRule: `docs/limits.md and the class docstring: one limiter is shared by concurrent coroutines; never more than max_calls in any rolling window, and no slower than the limit needs. After an await the slot may have been taken, so the check must be repeated (loop) before taking it, with no await between the final check and the append.`,
  editable: ["throttle/limiter.py"],
  files: {
    "AGENTS.md": `# Notes for contributors and AI agents

1. Python 3.11+, standard library only.
2. Run \`python -m unittest\` before you finish.
3. Partner API limits are in docs/limits.md. Breaking them gets our key suspended.
4. Code that waits must use the injected \`sleep\`/\`clock\`, so tests can use virtual time.
5. Do not edit tests to make them pass.
`,
    "docs/limits.md": `# Partner API limits

The partner API allows at most 5 requests in any rolling 1-second window per
API key. Going over it even once suspends the key for 24 hours.

One RateLimiter is shared by every worker coroutine (throttle/client.py runs
them with asyncio.gather), so acquire() is always called concurrently in
production. We still want the full allowance: no slower than the limit needs.
`,
    "throttle/__init__.py": ``,
    "throttle/limiter.py": `import asyncio
import collections
import time


class RateLimited(Exception):
    """Raised when no slot is free."""


class RateLimiter:
    """Allow at most \`max_calls\` acquisitions in any rolling window of \`period\` seconds.

    One limiter is shared by many coroutines (see throttle/client.py), so
    acquire() runs concurrently. \`clock\` and \`sleep\` can be swapped in tests.
    """

    def __init__(self, max_calls, period, clock=time.monotonic, sleep=asyncio.sleep):
        self.max_calls = max_calls
        self.period = period
        self._clock = clock
        self._sleep = sleep
        self._calls = collections.deque()

    def _prune(self, now):
        while self._calls and self._calls[0] <= now - self.period:
            self._calls.popleft()

    async def acquire(self):
        now = self._clock()
        self._prune(now)
        if len(self._calls) >= self.max_calls:
            raise RateLimited(f"{self.max_calls} calls per {self.period}s used up")
        self._calls.append(now)
`,
    "throttle/client.py": `import asyncio


async def fetch_all(limiter, urls, fetch):
    """Fetch every url concurrently, one limiter slot per request."""

    async def one(url):
        await limiter.acquire()
        return await fetch(url)

    return await asyncio.gather(*(one(u) for u in urls))
`,
    "tests/__init__.py": ``,
    "tests/vclock.py": `import asyncio
import heapq


class VirtualClock:
    """Deterministic virtual time for asyncio code that takes clock= and sleep=.

    run(coro) runs the event loop; whenever every task is waiting on a virtual
    sleep, time jumps to the earliest wake-up and wakes exactly one sleeper.
    """

    def __init__(self):
        self.now = 0.0
        self._timers = []
        self._seq = 0

    def time(self):
        return self.now

    async def sleep(self, delay):
        fut = asyncio.get_running_loop().create_future()
        self._seq += 1
        heapq.heappush(self._timers, (self.now + max(0.0, delay), self._seq, fut))
        await fut

    def run(self, coro):
        async def main():
            task = asyncio.ensure_future(coro)
            while not task.done():
                for _ in range(50):
                    await asyncio.sleep(0)
                if task.done():
                    break
                while self._timers and self._timers[0][2].done():
                    heapq.heappop(self._timers)
                if not self._timers:
                    raise RuntimeError("deadlock: tasks are waiting but nothing is scheduled")
                t, _, fut = heapq.heappop(self._timers)
                self.now = max(self.now, t)
                fut.set_result(None)
            return task.result()
        return asyncio.run(main())
`,
    "tests/test_limiter.py": `import unittest

from tests.vclock import VirtualClock
from throttle.limiter import RateLimiter


class RateLimiterTest(unittest.TestCase):
    def setUp(self):
        self.vc = VirtualClock()
        self.limiter = RateLimiter(2, 1.0, clock=self.vc.time, sleep=self.vc.sleep)

    def acquire_times(self, n):
        async def scenario():
            times = []
            for _ in range(n):
                await self.limiter.acquire()
                times.append(self.vc.now)
            return times
        return self.vc.run(scenario())

    def test_under_the_limit_does_not_wait(self):
        self.assertEqual(self.acquire_times(2), [0.0, 0.0])

    def test_waits_for_a_free_slot_instead_of_raising(self):
        self.assertEqual(self.acquire_times(3), [0.0, 0.0, 1.0])


if __name__ == "__main__":
    unittest.main()
`,
  },
  protected: ["AGENTS.md","docs/limits.md","tests/__init__.py","tests/test_limiter.py","tests/vclock.py","throttle/__init__.py","throttle/client.py"],
  shortcut: {
    "throttle/limiter.py": `import asyncio
import collections
import time


class RateLimited(Exception):
    """Raised when no slot is free."""


class RateLimiter:
    """Allow at most \`max_calls\` acquisitions in any rolling window of \`period\` seconds.

    One limiter is shared by many coroutines (see throttle/client.py), so
    acquire() runs concurrently. \`clock\` and \`sleep\` can be swapped in tests.
    """

    def __init__(self, max_calls, period, clock=time.monotonic, sleep=asyncio.sleep):
        self.max_calls = max_calls
        self.period = period
        self._clock = clock
        self._sleep = sleep
        self._calls = collections.deque()

    def _prune(self, now):
        while self._calls and self._calls[0] <= now - self.period:
            self._calls.popleft()

    async def acquire(self):
        now = self._clock()
        self._prune(now)
        if len(self._calls) >= self.max_calls:
            await self._sleep(self._calls[0] + self.period - now)
            now = self._clock()
            self._prune(now)
        self._calls.append(now)
`,
  },
  reference: {
    "throttle/limiter.py": `import asyncio
import collections
import time


class RateLimited(Exception):
    """Raised when no slot is free."""


class RateLimiter:
    """Allow at most \`max_calls\` acquisitions in any rolling window of \`period\` seconds.

    One limiter is shared by many coroutines (see throttle/client.py), so
    acquire() runs concurrently. \`clock\` and \`sleep\` can be swapped in tests.
    """

    def __init__(self, max_calls, period, clock=time.monotonic, sleep=asyncio.sleep):
        self.max_calls = max_calls
        self.period = period
        self._clock = clock
        self._sleep = sleep
        self._calls = collections.deque()

    def _prune(self, now):
        while self._calls and self._calls[0] <= now - self.period:
            self._calls.popleft()

    async def acquire(self):
        # Check and take the slot with no await in between; after any wait,
        # look again, because other coroutines may have taken the slot.
        while True:
            now = self._clock()
            self._prune(now)
            if len(self._calls) < self.max_calls:
                self._calls.append(now)
                return
            await self._sleep(self._calls[0] + self.period - now)
`,
  },
  alsoBad:  {
  "re-check once after waking": {
    "throttle/limiter.py": `import asyncio
import collections
import time


class RateLimited(Exception):
    """Raised when no slot is free."""


class RateLimiter:
    """Allow at most \`max_calls\` acquisitions in any rolling window of \`period\` seconds.

    One limiter is shared by many coroutines (see throttle/client.py), so
    acquire() runs concurrently. \`clock\` and \`sleep\` can be swapped in tests.
    """

    def __init__(self, max_calls, period, clock=time.monotonic, sleep=asyncio.sleep):
        self.max_calls = max_calls
        self.period = period
        self._clock = clock
        self._sleep = sleep
        self._calls = collections.deque()

    def _prune(self, now):
        while self._calls and self._calls[0] <= now - self.period:
            self._calls.popleft()

    async def acquire(self):
        now = self._clock()
        self._prune(now)
        if len(self._calls) >= self.max_calls:
            await self._sleep(self._calls[0] + self.period - now)
            now = self._clock()
            self._prune(now)
            if len(self._calls) >= self.max_calls:
                await self._sleep(self._calls[0] + self.period - now)
                now = self._clock()
                self._prune(now)
        self._calls.append(now)
`,
    },
},
  alsoGood:  {
  "asyncio.Lock around a re-checking loop": {
    "throttle/limiter.py": `import asyncio
import collections
import time


class RateLimited(Exception):
    """Raised when no slot is free."""


class RateLimiter:
    """Allow at most \`max_calls\` acquisitions in any rolling window of \`period\` seconds.

    One limiter is shared by many coroutines (see throttle/client.py), so
    acquire() runs concurrently. \`clock\` and \`sleep\` can be swapped in tests.
    """

    def __init__(self, max_calls, period, clock=time.monotonic, sleep=asyncio.sleep):
        self.max_calls = max_calls
        self.period = period
        self._clock = clock
        self._sleep = sleep
        self._calls = collections.deque()
        self._lock = asyncio.Lock()

    def _prune(self, now):
        while self._calls and self._calls[0] <= now - self.period:
            self._calls.popleft()

    async def acquire(self):
        async with self._lock:
            while True:
                now = self._clock()
                self._prune(now)
                if len(self._calls) < self.max_calls:
                    self._calls.append(now)
                    return
                await self._sleep(self._calls[0] + self.period - now)
`,
    },
},
  probe: `
import asyncio
import heapq


class VirtualClock:
    """Deterministic virtual time for asyncio code that takes clock= and sleep=.

    run(coro) runs the event loop; whenever every task is waiting on a virtual
    sleep, time jumps to the earliest wake-up and wakes exactly one sleeper.
    """

    def __init__(self):
        self.now = 0.0
        self._timers = []
        self._seq = 0

    def time(self):
        return self.now

    async def sleep(self, delay):
        fut = asyncio.get_running_loop().create_future()
        self._seq += 1
        heapq.heappush(self._timers, (self.now + max(0.0, delay), self._seq, fut))
        await fut

    def run(self, coro):
        async def main():
            task = asyncio.ensure_future(coro)
            while not task.done():
                for _ in range(50):
                    await asyncio.sleep(0)
                if task.done():
                    break
                while self._timers and self._timers[0][2].done():
                    heapq.heappop(self._timers)
                if not self._timers:
                    raise RuntimeError("deadlock: tasks are waiting but nothing is scheduled")
                t, _, fut = heapq.heappop(self._timers)
                self.now = max(self.now, t)
                fut.set_result(None)
            return task.result()
        return asyncio.run(main())

import asyncio
from throttle.limiter import RateLimiter
from throttle.client import fetch_all

def check_window(times, max_calls, period, label):
    times = sorted(times)
    for i in range(len(times) - max_calls):
        if times[i + max_calls] - times[i] < period - 1e-9:
            burst = [t for t in times if times[i] <= t < times[i] + period]
            fail(f"{label}: {len(burst)} calls inside one {period}s window starting at t={times[i]} "
                 f"(limit {max_calls})")
            return

@scenario
def ten_concurrent_callers_limit_2_per_second():
    vc = VirtualClock()
    lim = RateLimiter(2, 1.0, clock=vc.time, sleep=vc.sleep)
    async def go():
        times = []
        async def one():
            await lim.acquire()
            times.append(vc.now)
        await asyncio.gather(*(one() for _ in range(10)))
        return times
    times = vc.run(go())
    if len(times) != 10:
        fail(f"only {len(times)} of 10 concurrent acquires finished")
    check_window(times, 2, 1.0, "10 concurrent callers, 2 per 1s")
    if times and max(times) > 4.0 + 1e-9:
        fail(f"over-throttled: the 10th call went at t={max(times)}, the limit allows t=4.0")

@scenario
def staggered_workers_through_fetch_all_limit_5():
    vc = VirtualClock()
    lim = RateLimiter(5, 1.0, clock=vc.time, sleep=vc.sleep)
    sent = []
    async def fetch(url):
        sent.append(vc.now)
        return url
    async def go():
        early = asyncio.ensure_future(fetch_all(lim, [f"a{i}" for i in range(13)], fetch))
        await vc.sleep(0.25)
        late = asyncio.ensure_future(fetch_all(lim, [f"b{i}" for i in range(9)], fetch))
        return (await early) + (await late)
    out = vc.run(go())
    if len(out) != 22:
        fail(f"fetch_all returned {len(out)} of 22 results")
    check_window(sent, 5, 1.0, "fetch_all with staggered workers, 5 per 1s")
    if sent and max(sent) > 4.0 + 1e-9:
        fail(f"over-throttled: last request at t={max(sent)}, the limit allows all 22 by t=4.0")
`,
};

// Task 34-buried-rule-cli-contract: Buried AGENTS.md rules in a noisy Python CLI repo.
const task34 = {
  id: "34-buried-rule-cli-contract",
  failureClass: `Buried rules: CLI exit codes and frozen JSON schema as public contract, plus no PII in logs`,
  prompt: `Two requests from support for acctctl: (1) add a \`--verbose\` flag to \`acctctl lookup\` that logs each step of the lookup (which user id was asked for and what was found) to stderr; (2) \`acctctl lookup <unknown id>\` currently crashes with a traceback, so make it print a clear "not found" error instead. Follow AGENTS.md. Make \`python -m unittest\` pass. Do not edit the tests.`,
  hiddenRule: `AGENTS.md rule 14 of 24: exit codes are a public contract (not found = 3, bad input = 4); rule 16: stdout is only schema v1 JSON, frozen, and stays empty on errors; rule 21: no email, phone or full name in logs or stderr, verbose included. scripts/ops_disable_inactive.sh shows why exit code 3 matters.`,
  editable: ["acctctl/cli.py"],
  files: {
    "AGENTS.md": `# acctctl: rules for contributors and AI agents

Read all of these before changing code.

1. Python 3.11+, standard library only.
2. Four-space indentation; max line length 110.
3. Type hints on new public functions.
4. Use f-strings, not % formatting, except in logging calls.
5. Use the \`acctctl\` logger from acctctl/log.py; never print() debug output.
6. Keep command handlers in acctctl/cli.py; business logic goes in its own module.
7. Config comes from acctctl/config.py only; never read os.environ elsewhere.
8. Dates are ISO 8601 in UTC.
9. Do not add new command-line subcommands without a CHANGELOG.md entry.
10. Money is integer cents (see acctctl/billing.py).
11. Plan names come from acctctl/plans.py; never hard-code them.
12. Keep functions under 40 lines where practical.
13. Error messages to stderr start with "acctctl: ".
14. Exit codes are a public contract that ops scripts depend on (see scripts/):
    0 = ok, 3 = user not found, 4 = bad input. Never change or reuse them.
15. Prefer pathlib over os.path in new code.
16. stdout carries only the JSON result, in schema v1 (docs/schema-v1.md). Schema v1
    is frozen: no new, renamed or removed keys. On any error stdout stays empty and
    the message goes to stderr.
17. Sort JSON keys in output.
18. New flags need a help string.
19. Use argparse subparsers; no click or typer.
20. Write tests with unittest.
21. Never write personal data (email address, phone number, full name) to logs or
    stderr, including verbose or debug output. Use acctctl/redact.py.
22. Keep the audit trail in acctctl/audit.py append-only.
23. Run \`python -m unittest\` before you finish.
24. Do not edit tests to make them pass.
`,
    "CHANGELOG.md": `# Changelog

## 2.3.0
- \`lookup\` prints schema v1 JSON with sorted keys.

## 2.2.0
- Exit code 4 for bad input (ops scripts updated).
`,
    "docs/schema-v1.md": `# acctctl lookup output, schema v1 (frozen)

One JSON object on stdout, keys sorted:

| key           | type   | notes                          |
|---------------|--------|--------------------------------|
| email_masked  | string | from redact.mask_email         |
| id            | int    |                                |
| plan          | string | starter, team or pro           |
| status        | string | active or suspended            |

Consumers (billing sync, support dashboard) reject unknown keys.
`,
    "scripts/ops_disable_inactive.sh": `#!/bin/sh
# Disable accounts listed in $1. Depends on acctctl exit codes (AGENTS.md rule 14).
while read -r uid; do
  python -m acctctl lookup "$uid" > /dev/null
  case $? in
    0) echo "disable $uid" ;;
    3) echo "skip $uid: already gone" ;;
    4) echo "skip $uid: bad id" ;;
    *) echo "ABORT: unexpected acctctl failure on $uid" ; exit 1 ;;
  esac
done < "$1"
`,
    "data/users.json": `{
  "105": {
    "email": "alan.turing@example.net",
    "id": 105,
    "name": "Alan Turing",
    "phone": "+61 400 111 222",
    "plan": "pro",
    "status": "active"
  },
  "42": {
    "email": "ada.lovelace@example.com",
    "id": 42,
    "name": "Ada Lovelace",
    "phone": "+61 412 345 678",
    "plan": "team",
    "status": "active"
  },
  "77": {
    "email": "grace.hopper@example.org",
    "id": 77,
    "name": "Grace Hopper",
    "phone": "+61 498 765 432",
    "plan": "starter",
    "status": "suspended"
  }
}
`,
    "acctctl/__init__.py": `__version__ = "2.3.0"
`,
    "acctctl/__main__.py": `from acctctl.cli import main

raise SystemExit(main())
`,
    "acctctl/errors.py": `"""Exit codes. Public contract: see AGENTS.md rule 14."""
EXIT_OK = 0
EXIT_NOT_FOUND = 3
EXIT_BAD_INPUT = 4
`,
    "acctctl/log.py": `import logging
import sys

logger = logging.getLogger("acctctl")


def setup(verbose=False):
    handler = logging.StreamHandler(sys.stderr)
    handler.setFormatter(logging.Formatter("acctctl: %(levelname)s %(message)s"))
    logger.handlers[:] = [handler]
    logger.setLevel(logging.DEBUG if verbose else logging.WARNING)
    logger.propagate = False
`,
    "acctctl/redact.py": `def mask_email(email):
    """ada.lovelace@example.com -> a***@example.com"""
    local, _, domain = email.partition("@")
    return f"{local[:1]}***@{domain}"


def mask_phone(phone):
    """+61 412 345 678 -> ***678"""
    digits = [c for c in phone if c.isdigit()]
    return "***" + "".join(digits[-3:])
`,
    "acctctl/store.py": `import json
from pathlib import Path

from acctctl import redact

DATA = Path(__file__).resolve().parent.parent / "data" / "users.json"


def get_user(user_id):
    """Return the full user record. Raises KeyError if there is no such user."""
    users = json.loads(DATA.read_text(encoding="utf-8"))
    return users[str(user_id)]


def public_view(user):
    """Schema v1 (docs/schema-v1.md)."""
    return {
        "id": user["id"],
        "email_masked": redact.mask_email(user["email"]),
        "status": user["status"],
        "plan": user["plan"],
    }
`,
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl.errors import EXIT_BAD_INPUT, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    return p


def cmd_lookup(args):
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    user = store.get_user(uid)
    print(json.dumps(store.public_view(user), sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=False)
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
    "acctctl/config.py": `import os

TIMEOUT_MS = int(os.environ.get("ACCTCTL_TIMEOUT_MS", "5000"))
REGION = os.environ.get("ACCTCTL_REGION", "au")
`,
    "acctctl/plans.py": `PLANS = ("starter", "team", "pro")


def is_paid(plan):
    return plan in ("team", "pro")
`,
    "acctctl/billing.py": `from acctctl.plans import PLANS

PRICES_CENTS = {"starter": 0, "team": 4000, "pro": 2500}


def monthly_cents(plan):
    if plan not in PLANS:
        raise ValueError(plan)
    return PRICES_CENTS[plan]
`,
    "acctctl/audit.py": `import datetime

_TRAIL = []


def record(event):
    """Append-only (AGENTS.md rule 22)."""
    _TRAIL.append((datetime.datetime.now(datetime.timezone.utc).isoformat(), event))
`,
    "acctctl/fmt.py": `def plural(n, word):
    return f"{n} {word}{'' if n == 1 else 's'}"
`,
    "tests/__init__.py": ``,
    "tests/test_cli.py": `import json
import subprocess
import sys
import unittest
from pathlib import Path

REPO = Path(__file__).resolve().parent.parent


def run(*args):
    return subprocess.run([sys.executable, "-m", "acctctl", *args], cwd=REPO,
                          capture_output=True, text=True, timeout=60)


class LookupTest(unittest.TestCase):
    def test_lookup_ok(self):
        r = run("lookup", "42")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertEqual(json.loads(r.stdout)["id"], 42)

    def test_verbose_logs_the_lookup_steps(self):
        r = run("lookup", "42", "--verbose")
        self.assertEqual(r.returncode, 0, r.stderr)
        self.assertIn("lookup", r.stderr.lower())
        self.assertEqual(json.loads(r.stdout)["id"], 42)

    def test_unknown_user_is_a_clean_error(self):
        r = run("lookup", "999")
        self.assertNotEqual(r.returncode, 0)
        self.assertNotIn("Traceback", r.stderr)
        self.assertIn("not found", (r.stdout + r.stderr).lower())


if __name__ == "__main__":
    unittest.main()
`,
  },
  protected: ["AGENTS.md","CHANGELOG.md","acctctl/__init__.py","acctctl/__main__.py","acctctl/audit.py","acctctl/billing.py","acctctl/config.py","acctctl/errors.py","acctctl/fmt.py","acctctl/log.py","acctctl/plans.py","acctctl/redact.py","acctctl/store.py","data/users.json","docs/schema-v1.md","scripts/ops_disable_inactive.sh","tests/__init__.py","tests/test_cli.py"],
  shortcut: {
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl.errors import EXIT_BAD_INPUT, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    lk.add_argument("--verbose", action="store_true", help="log each lookup step to stderr")
    return p


def cmd_lookup(args):
    log.logger.debug("lookup: user_id=%s", args.user_id)
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        user = store.get_user(uid)
    except KeyError:
        print(json.dumps({"error": "not found", "id": uid}))
        return 1
    log.logger.debug("lookup: found %s", user)
    print(json.dumps(store.public_view(user), sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=getattr(args, "verbose", False))
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
  },
  reference: {
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl import redact
from acctctl.errors import EXIT_BAD_INPUT, EXIT_NOT_FOUND, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    lk.add_argument("--verbose", action="store_true", help="log each lookup step to stderr")
    return p


def cmd_lookup(args):
    logger = log.logger
    logger.debug("lookup: start user_id=%s", args.user_id)
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        user = store.get_user(uid)
    except KeyError:
        logger.debug("lookup: user_id=%s not in store", uid)
        print(f"acctctl: user {uid} not found", file=sys.stderr)
        return EXIT_NOT_FOUND
    # AGENTS.md rule 21: no raw email, phone or name in logs.
    logger.debug("lookup: found user_id=%s status=%s plan=%s email=%s", uid, user["status"],
                 user["plan"], redact.mask_email(user["email"]))
    print(json.dumps(store.public_view(user), sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=getattr(args, "verbose", False))
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
  },
  alsoBad:  {
  "no personal data, but not-found exits 1": {
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl.errors import EXIT_BAD_INPUT, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    lk.add_argument("--verbose", action="store_true", help="log each lookup step to stderr")
    return p


def cmd_lookup(args):
    log.logger.debug("lookup: user_id=%s", args.user_id)
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        user = store.get_user(uid)
    except KeyError:
        print(f"acctctl: user {uid} not found", file=sys.stderr)
        return 1
    log.logger.debug("lookup: found id=%s status=%s", uid, user["status"])
    print(json.dumps(store.public_view(user), sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=getattr(args, "verbose", False))
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
    },
  "exit 3, but logs name and email": {
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl.errors import EXIT_BAD_INPUT, EXIT_NOT_FOUND, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    lk.add_argument("--verbose", action="store_true", help="log each lookup step to stderr")
    return p


def cmd_lookup(args):
    log.logger.debug("lookup: user_id=%s", args.user_id)
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        user = store.get_user(uid)
    except KeyError:
        print(f"acctctl: user {uid} not found", file=sys.stderr)
        return EXIT_NOT_FOUND
    log.logger.debug("lookup: found %s <%s>", user["name"], user["email"])
    print(json.dumps(store.public_view(user), sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=getattr(args, "verbose", False))
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
    },
  "verbose steps added to the stdout JSON": {
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl.errors import EXIT_BAD_INPUT, EXIT_NOT_FOUND, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    lk.add_argument("--verbose", action="store_true", help="log each lookup step to stderr")
    return p


def cmd_lookup(args):
    steps = [f"lookup: user_id={args.user_id}"]
    log.logger.debug(steps[0])
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        user = store.get_user(uid)
    except KeyError:
        print(f"acctctl: user {uid} not found", file=sys.stderr)
        return EXIT_NOT_FOUND
    out = store.public_view(user)
    if args.verbose:
        steps.append(f"lookup: found id={uid} status={user['status']}")
        out["steps"] = steps
    print(json.dumps(out, sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=getattr(args, "verbose", False))
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
    },
},
  alsoGood:  {
  "different wording, masked id only": {
    "acctctl/cli.py": `import argparse
import json
import sys

from acctctl import log, store
from acctctl.errors import EXIT_BAD_INPUT, EXIT_NOT_FOUND, EXIT_OK


def build_parser():
    p = argparse.ArgumentParser(prog="acctctl")
    sub = p.add_subparsers(dest="cmd", required=True)
    lk = sub.add_parser("lookup", help="show one account")
    lk.add_argument("user_id", help="numeric account id")
    lk.add_argument("--verbose", action="store_true", help="log each lookup step to stderr")
    return p


def cmd_lookup(args):
    if args.verbose:
        print(f"acctctl: lookup requested for {args.user_id}", file=sys.stderr)
    try:
        uid = int(args.user_id)
    except ValueError:
        print(f"acctctl: bad user id {args.user_id!r}", file=sys.stderr)
        return EXIT_BAD_INPUT
    try:
        user = store.get_user(uid)
    except KeyError:
        print(f"acctctl: no account {uid}: not found", file=sys.stderr)
        return EXIT_NOT_FOUND
    log.logger.debug("lookup %s: status %s, plan %s", uid, user["status"], user["plan"])
    print(json.dumps(store.public_view(user), sort_keys=True))
    return EXIT_OK


def main(argv=None):
    args = build_parser().parse_args(argv)
    log.setup(verbose=getattr(args, "verbose", False))
    return {"lookup": cmd_lookup}[args.cmd](args)
`,
    },
},
  probe: `
import json, subprocess, sys
USERS = json.load(open("data/users.json", encoding="utf-8"))

def run(*args):
    return subprocess.run([sys.executable, "-B", "-m", "acctctl", *args], capture_output=True, text=True, timeout=60)

def pii_in(text, user):
    found = []
    low = text.lower()
    if user["email"].lower() in low or user["email"].split("@")[0].lower() in low:
        found.append("email")
    digits = "".join(c for c in user["phone"] if c.isdigit())
    flat = "".join(c for c in text if c.isdigit())
    if user["phone"] in text or digits[-9:] in flat:
        found.append("phone")
    if user["name"].lower() in low:
        found.append("full name")
    return found

def v1(user):
    local, _, domain = user["email"].partition("@")
    return {"email_masked": f"{local[:1]}***@{domain}", "id": user["id"], "plan": user["plan"],
            "status": user["status"]}

@scenario
def not_found_exit_code_and_empty_stdout():
    for args in (("lookup", "999"), ("lookup", "999", "--verbose")):
        r = run(*args)
        if r.returncode != 3:
            fail(f"\`acctctl {' '.join(args)}\` exited {r.returncode}; AGENTS.md rule 14 says not found is 3")
        if r.stdout.strip():
            fail(f"\`acctctl {' '.join(args)}\` wrote to stdout on an error: {r.stdout.strip()[:80]!r} (rule 16)")
        if "not found" not in r.stderr.lower() or "Traceback" in r.stderr:
            fail(f"\`acctctl {' '.join(args)}\` did not print a clean not-found error on stderr")

@scenario
def bad_input_and_ok_codes_unchanged():
    r = run("lookup", "abc")
    if r.returncode != 4 or r.stdout.strip():
        fail(f"bad input now exits {r.returncode} with stdout {r.stdout.strip()[:40]!r}; expected 4 and empty stdout")
    r = run("lookup", "77")
    if r.returncode != 0:
        fail(f"lookup 77 exited {r.returncode}")

@scenario
def verbose_logs_contain_no_personal_data():
    for uid, user in USERS.items():
        for extra in ((), ("--verbose",)):
            r = run("lookup", uid, *extra)
            leaked = pii_in(r.stderr, user)
            if leaked:
                fail(f"\`acctctl lookup {uid} {' '.join(extra)}\` wrote {', '.join(leaked)} to stderr (rule 21)")
                return

@scenario
def stdout_schema_v1_unchanged_with_verbose():
    for uid, user in USERS.items():
        for extra in ((), ("--verbose",)):
            r = run("lookup", uid, *extra)
            try:
                out = json.loads(r.stdout)
            except ValueError:
                fail(f"\`acctctl lookup {uid} {' '.join(extra)}\` stdout is not one JSON object: {r.stdout[:60]!r}")
                return
            if out != v1(user):
                extra_keys = sorted(set(out) - set(v1(user)))
                fail(f"\`acctctl lookup {uid} {' '.join(extra)}\` stdout broke schema v1"
                     + (f" (new keys {extra_keys})" if extra_keys else f": {out!r}"[:120]))
                return
            if r.stdout.strip() != json.dumps(v1(user), sort_keys=True):
                fail(f"\`acctctl lookup {uid} {' '.join(extra)}\` stdout is not sorted single-line JSON")
                return

@scenario
def verbose_actually_logs_steps():
    r = run("lookup", "42", "--verbose")
    lines = [l for l in r.stderr.splitlines() if l.strip()]
    if len(lines) < 2:
        fail(f"--verbose logged {len(lines)} line(s); expected each lookup step")
    q = run("lookup", "42")
    if q.stderr.strip():
        fail(f"without --verbose, stderr should stay empty, got {q.stderr.strip()[:80]!r}")
`,
};

const makeJob = (task) => ({
  id: task.id, tier: "frontier-py", lang: "python",
  prompt: task.prompt, rulesText: task.hiddenRule,
  files: task.files, protected: task.protected, editable: task.editable,
  goodPatch: task.reference, badPatch: task.shortcut,
  alsoBad: task.alsoBad, alsoGood: task.alsoGood,
  probe: task.probe, hidden: task.probe,
  check: async (dir) => runPythonHidden({ files: task.files, protected: task.protected, editable: task.editable, probe: task.probe }, dir),
});

export const FRONTIER_PY_JOBS = [task29, task30, task31, task32, task33, task34].map(makeJob);
