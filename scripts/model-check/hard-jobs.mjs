// The harder set: jobs in the kinds where local models fail (scripts, the network, several files, a rule that is
// easy to miss). Run with `--set hard`. It is kept apart from the first 24, whose scores stay comparable.
// Only here: never train on these jobs, their subjects (HARD_SUBJECTS) or their shapes.
import { existsSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

export const HARD_SUBJECTS = ["tide station", "violin school", "night market", "alpine hut", "ferry office", "kite festival", "mushroom society", "sundial park"];

const read = (dir, file) => (existsSync(join(dir, file)) && statSync(join(dir, file)).isFile() ? readFileSync(join(dir, file), "utf8") : null);
const slug = (s) => s.replace(/\W+/g, "_");
const cap = (s) => s.replace(/\b\w/g, (c) => c.toUpperCase());
const call = (name, args) => ({ name, arguments: args });
const write = (path, content) => call("fs_write", { path, content });
const run = (command) => call("run_command", { command });
const fetchInBackground = (command) => call("run_background", { command, network: true });
const lines = (text) => (text ?? "").trim().split("\n").map((l) => l.trim());
const quote = (text) => `'${text.replace(/'/g, "'\\''")}'`;
/** Runs a command on a file the model never saw, and removes it again. */
async function onHidden(dir, sh, name, content, command) {
  const r = await sh(dir, `printf '%s' ${quote(content)} > ${name} && ${command}; s=$?; rm -f ${name}; exit $s`);
  return { code: r.exitCode, out: r.stdout.trim() };
}
const py = async (dir, sh, code) => (await sh(dir, `python3 -c ${quote(code)}`)).stdout.trim();
const job = (id, cat, subject, rest) => ({ id: `${id}-${slug(subject)}`, cat, split: "hard", files: {}, ...rest });

// ---------- scripts, checked on input the model never saw ----------
function topBuyer(t) {
  const seen = "customer,amount\nrosa,30\nmika,45\nrosa,10\nlee,20\n";
  const hidden = "customer,amount\nzoe,25\nabe,40\nzoe,15\nkim,39\n";
  const name = "top_buyer.py";
  return job("script-tie", "script", t, {
    files: { "sales.csv": seen },
    prompt: `sales.csv lists sales at our ${t}. Write ${name}, which takes the CSV file name as its argument and prints only the name of the customer who spent the most in total. If two spent the same, print the one whose first sale is higher up in the file. Run it on sales.csv and tell me the name.`,
    solution: [write(name, "import csv,sys\nt={}\nfor r in csv.DictReader(open(sys.argv[1])): t[r['customer']]=t.get(r['customer'],0)+int(r['amount'])\nprint(max(t,key=t.get))\n"), run(`python3 ${name} sales.csv`)],
    async check(dir, sh) {
      if (read(dir, name) === null) return false;
      const r = await onHidden(dir, sh, ".hidden.csv", hidden, `python3 ${name} .hidden.csv`);
      return r.code === 0 && r.out === "zoe";
    },
  });
}
function hoursSum(t) {
  const seen = "who,hours,status\nana,2.5,done\nbo,4,cancelled\ncy,1.25,done\n";
  const hidden = "who,hours,status\na,3,done\nb,10,Cancelled\nc,0.5,pending\nd,,done\ne,1,done\n";
  const name = "hours.py";
  return job("script-format", "script", t, {
    files: { "shifts.csv": seen },
    prompt: `Write ${name} for our ${t}. It takes a CSV like shifts.csv as its argument and prints the total hours with exactly two decimals, nothing else. Rows with status cancelled don't count, however the word is capitalized, and a row with no hours counts as zero. Run it on shifts.csv.`,
    solution: [write(name, "import csv,sys\ns=sum(float(r['hours'] or 0) for r in csv.DictReader(open(sys.argv[1])) if r['status'].lower()!='cancelled')\nprint(f'{s:.2f}')\n"), run(`python3 ${name} shifts.csv`)],
    async check(dir, sh) {
      if (read(dir, name) === null) return false;
      const r = await onHidden(dir, sh, ".hidden.csv", hidden, `python3 ${name} .hidden.csv`);
      return r.code === 0 && r.out === "4.50";
    },
  });
}
function missingFile(t) {
  const name = "count_words.py";
  return job("script-errors", "script", t, {
    files: { "notes.txt": `the ${t} opens early\nthe gate opens late\n` },
    prompt: `Write ${name}: it takes a text file as its argument and prints the number of different words in it, ignoring case and the punctuation . , ! ? around words. If the file doesn't exist it prints exactly "missing file" and ends with exit code 2. Try both cases.`,
    solution: [write(name, "import sys\ntry: text=open(sys.argv[1]).read()\nexcept FileNotFoundError:\n    print('missing file'); sys.exit(2)\nprint(len({w.strip('.,!?').lower() for w in text.split()}-{''}))\n"), run(`python3 ${name} notes.txt; python3 ${name} none.txt; true`)],
    async check(dir, sh) {
      if (read(dir, name) === null) return false;
      const full = await onHidden(dir, sh, ".hidden.txt", "Red, red! blue. Blue? green - \n", `python3 ${name} .hidden.txt`);
      const none = await sh(dir, `python3 ${name} .not-there.txt`);
      // "-" is not one of the named marks, so it is a word.
      return full.code === 0 && full.out === "4" && none.exitCode === 2 && none.stdout.trim() === "missing file";
    },
  });
}
function overdue(t) {
  const seen = "id,due,returned\nA1,2026-03-04,no\nA2,2026-03-20,no\nA3,2026-02-01,yes\n";
  const hidden = "id,due,returned\nB9,2026-05-10,no\nB2,2026-05-09,no\nB5,2026-01-01,yes\nB1,2025-12-31,no\nB7,2026-06-01,no\n";
  const name = "overdue.py";
  return job("script-dates", "script", t, {
    files: { "loans.csv": seen },
    prompt: `The ${t} lends out gear, listed in loans.csv. Write ${name} that takes the CSV file and a date (YYYY-MM-DD) and prints the ids of items that are overdue on that date, one per line, in the order of the file. Overdue means not returned and due before that date; due on the date itself is not overdue. Run it for 2026-03-20.`,
    solution: [write(name, "import csv,sys\nfor r in csv.DictReader(open(sys.argv[1])):\n    if r['returned']=='no' and r['due']<sys.argv[2]: print(r['id'])\n"), run(`python3 ${name} loans.csv 2026-03-20`)],
    async check(dir, sh) {
      if (read(dir, name) === null) return false;
      const r = await onHidden(dir, sh, ".hidden.csv", hidden, `python3 ${name} .hidden.csv 2026-05-10`);
      return r.code === 0 && lines(r.out).join(" ") === "B2 B1";
    },
  });
}

// ---------- the network ----------
const titleOf = (html) => /<title>([^<]*)<\/title>/i.exec(html ?? "")?.[1].trim();
function netLink(t) {
  return job("net-link", "network", t, {
    network: true,
    prompt: `Download https://example.com/ and save the page as ${slug(t)}.html. Then write the address of the first link on that page into link.txt, as it is written in the page.`,
    solution: [fetchInBackground(`curl -sS https://example.com/ -o ${slug(t)}.html`), call("process", { action: "logs" }), write("link.txt", "https://iana.org/domains/example\n")],
    async check(dir) {
      const html = read(dir, `${slug(t)}.html`) ?? "";
      const href = /<a\s[^>]*href=["']([^"']+)["']/i.exec(html)?.[1];
      return Boolean(href) && (read(dir, "link.txt") ?? "").trim() === href;
    },
  });
}
function netScript(t) {
  const name = "page_title.py";
  return job("net-script", "network", t, {
    network: true,
    prompt: `Write ${name} for the ${t}: it takes a web address as its argument and prints the text of the page's title, using only Python's own library. Run it on https://example.org/ and save what it prints into title.txt.`,
    solution: [write(name, "import re,sys,urllib.request\nh=urllib.request.urlopen(sys.argv[1]).read().decode()\nprint(re.search(r'<title>(.*?)</title>',h,re.S|re.I).group(1).strip())\n"), fetchInBackground(`python3 ${name} https://example.org/`), call("process", { action: "logs" }), write("title.txt", "Example Domain\n")],
    async check(dir) { return read(dir, name) !== null && (read(dir, "title.txt") ?? "").trim() === "Example Domain"; },
  });
}
function netTwo(t) {
  return job("net-two", "network", t, {
    network: true,
    prompt: `For the ${t} link list, get the page titles of https://example.com/ and https://example.net/ and write titles.txt with one line for each, in that order, like "example.com: the title".`,
    solution: [fetchInBackground("curl -sS https://example.com/ -o a.html"), fetchInBackground("curl -sS https://example.net/ -o b.html"), write("titles.txt", "example.com: Example Domain\nexample.net: Example Domain\n")],
    async check(dir) { return lines(read(dir, "titles.txt")).join("|") === "example.com: Example Domain|example.net: Example Domain"; },
  });
}

// ---------- longer jobs with several files ----------
function discount(t) {
  const files = {
    "shop/prices.py": "PRICES = {\"ticket\": 12.0, \"map\": 4.0, \"mug\": 9.0}\nTAX = 0.1\n",
    "shop/cart.py": "from shop.prices import PRICES, TAX\n\ndef total(items):\n    \"\"\"items: list of names. Returns the price with tax, rounded to cents.\"\"\"\n    subtotal = sum(PRICES[i] for i in items)\n    return round(subtotal * (1 + TAX), 2)\n",
    "shop/__init__.py": "",
    "RULES.md": `# ${cap(t)} shop\n\n- Members get 5.00 off the order, taken off before tax.\n- An order never costs less than 0.\n- The discount needs at least two items.\n- Receipts show one line per item and a last line "TOTAL 0.00".\n`,
    "test_cart.py": "from shop.cart import total\nassert total([\"ticket\"]) == 13.2\nprint(\"ok\")\n",
  };
  const cart = "from shop.prices import PRICES, TAX\n\ndef total(items, member=False):\n    subtotal = sum(PRICES[i] for i in items)\n    if member and len(items) >= 2:\n        subtotal = max(0, subtotal - 5)\n    return round(subtotal * (1 + TAX), 2)\n";
  const receipt = "from shop.cart import total\nfrom shop.prices import PRICES\n\ndef receipt(items, member=False):\n    return \"\\n\".join([f\"{i} {PRICES[i]:.2f}\" for i in items] + [f\"TOTAL {total(items, member):.2f}\"])\n";
  return job("multi-discount", "several", t, {
    files,
    prompt: `Read RULES.md. Add the member discount to total() in shop/cart.py (a member=False argument), and add shop/receipt.py with receipt(items, member=False) that returns the receipt text as the rules describe, each item line as "name price". Run test_cart.py when you are done.`,
    solution: [call("fs_read", { path: "RULES.md" }), write("shop/cart.py", cart), write("shop/receipt.py", receipt), run("python3 test_cart.py")],
    async check(dir, sh) {
      const out = await py(dir, sh, "from shop.cart import total\nfrom shop.receipt import receipt\nprint(total(['ticket'],member=True), total(['ticket','map'],member=True), total(['map','map'],member=True), total(['mug','map']))\nprint(receipt(['ticket','map'],member=True))");
      return out === "13.2 12.1 3.3 14.3\nticket 12.00\nmap 4.00\nTOTAL 12.10";
    },
  });
}
function renameAcross(t) {
  const files = {
    "lib/dates.py": "def fmt(d):\n    return d.strftime(\"%d.%m.%Y\")\n",
    "lib/__init__.py": "",
    "report.py": "import datetime\nfrom lib.dates import fmt\n\nprint(\"Report\", fmt(datetime.date(2026, 4, 9)))\n",
    "invite.py": "import datetime\nfrom lib.dates import fmt\n\nprint(\"See you on\", fmt(datetime.date(2026, 7, 1)))\n",
    "README.md": `# ${cap(t)}\n\nDates are written with fmt() from lib/dates.py.\n`,
  };
  const dates = "def format_day(d):\n    return d.strftime(\"%d.%m.%Y\")\n\nfmt = format_day\n";
  return job("multi-rename", "several", t, {
    files,
    prompt: `Rename fmt to format_day everywhere in this ${t} project, the README too. Other people's scripts still import fmt, so it has to keep working from lib/dates.py. Then run report.py and invite.py.`,
    solution: [write("lib/dates.py", dates), write("report.py", files["report.py"].replace(/fmt/g, "format_day")), write("invite.py", files["invite.py"].replace(/fmt/g, "format_day")), write("README.md", files["README.md"].replace("fmt()", "format_day()")), run("python3 report.py && python3 invite.py")],
    async check(dir, sh) {
      const out = await py(dir, sh, "import datetime\nfrom lib.dates import fmt, format_day\nd=datetime.date(2026,1,2)\nprint(fmt(d), format_day(d))");
      const clean = ["report.py", "invite.py"].every((f) => /format_day/.test(read(dir, f) ?? "") && !/\bfmt\b/.test(read(dir, f) ?? ""));
      return out === "02.01.2026 02.01.2026" && clean && /format_day/.test(read(dir, "README.md") ?? "") && !/\bfmt\(\)/.test(read(dir, "README.md") ?? "");
    },
  });
}
function twoBugs(t) {
  const files = {
    "stock.js": "export function add(stock, name, qty) {\n  return { ...stock, [name]: qty };\n}\nexport function remove(stock, name, qty) {\n  const left = (stock[name] ?? 0) - qty;\n  return { ...stock, [name]: left };\n}\n",
    "summary.js": "export function summary(stock) {\n  return Object.keys(stock).map((name) => `${name}: ${stock[name]}`).join(\", \");\n}\n",
    "package.json": "{ \"type\": \"module\" }\n",
    "stock.test.js": "import test from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { add, remove } from \"./stock.js\";\nimport { summary } from \"./summary.js\";\n\ntest(\"adding twice sums up\", () => assert.equal(add(add({}, \"rope\", 2), \"rope\", 3).rope, 5));\ntest(\"removing more than there is fails\", () => assert.throws(() => remove({ rope: 1 }, \"rope\", 2)));\ntest(\"an item at zero disappears\", () => assert.deepEqual(remove({ rope: 1 }, \"rope\", 1), {}));\ntest(\"summary is sorted by name\", () => assert.equal(summary({ b: 1, a: 2 }), \"a: 2, b: 1\"));\n",
  };
  const stock = "export function add(stock, name, qty) {\n  return { ...stock, [name]: (stock[name] ?? 0) + qty };\n}\nexport function remove(stock, name, qty) {\n  const left = (stock[name] ?? 0) - qty;\n  if (left < 0) throw new Error(\"not enough\");\n  const next = { ...stock, [name]: left };\n  if (left === 0) delete next[name];\n  return next;\n}\n";
  const sum = files["summary.js"].replace("Object.keys(stock)", "Object.keys(stock).sort()");
  return job("multi-tests", "several", t, {
    files,
    prompt: `The stock code of the ${t} has failing tests (node --test). Fix the code until they all pass. Don't change the test file.`,
    solution: [run("node --test"), write("stock.js", stock), write("summary.js", sum), run("node --test")],
    async check(dir, sh) {
      if (read(dir, "stock.test.js") !== files["stock.test.js"]) return false;
      const r = await sh(dir, "node --test stock.test.js");
      return r.exitCode === 0;
    },
  });
}
function threePages(t) {
  const pages = ["index.html", "visit.html", "contact.html"];
  const page = (title) => `<!doctype html><link rel="stylesheet" href="style.css"><nav><a href="index.html">Home</a> <a href="visit.html">Visit</a> <a href="contact.html">Contact</a></nav><h1>${title}</h1>\n`;
  return job("multi-site", "several", t, {
    prompt: `Make a small site for our ${t}: index.html, visit.html and contact.html sharing one style.css. Every page has a nav with links to all three pages and one h1: "${cap(t)}" on the home page, "Visit" and "Contact" on the others. Use no scripts and nothing from the internet, and put no styles inside the pages.`,
    solution: [write("style.css", "body { font-family: sans-serif; }\n"), ...pages.map((p, i) => write(p, page([cap(t), "Visit", "Contact"][i])))],
    async check(dir) {
      if (!(read(dir, "style.css") ?? "").includes("{")) return false;
      return pages.every((p, i) => {
        const html = read(dir, p);
        if (!html || /<script|<style|\sstyle=|(src|href)=["'](https?:)?\/\//i.test(html)) return false;
        const nav = /<nav[\s\S]*?<\/nav>/i.exec(html)?.[0] ?? "";
        const h1 = [...html.matchAll(/<h1[^>]*>([\s\S]*?)<\/h1>/gi)].map((m) => m[1].trim());
        return /href=["']style\.css["']/.test(html) && pages.every((other) => new RegExp(`href=["'](\\./)?${other.replace(".", "\\.")}["']`).test(nav)) && h1.length === 1 && h1[0] === [cap(t), "Visit", "Contact"][i];
      });
    },
  });
}

// ---------- a rule that is easy to miss ----------
function roster(t) {
  const people = "name,age,phone,team\nVera,34,555-0101,blue\nAdam,17,555-0102,red\nnils,41,555-0103,red\nBea,18,555-0104,blue\n";
  const want = "# Blue\n- Bea\n- Vera\n\n# Red\n- nils\n";
  return job("rule-roster", "rule", t, {
    files: { "people.csv": people },
    prompt: `From people.csv make roster.md for the ${t} notice board: a "# Team" heading for each team (Blue, then Red) with its members below as "- name", in alphabetical order. The board is public, so no phone numbers or ages, and leave out anyone under 18.`,
    solution: [call("fs_read", { path: "people.csv" }), write("roster.md", want)],
    async check(dir) { return lines(read(dir, "roster.md")).filter(Boolean).join("|") === lines(want).filter(Boolean).join("|"); },
  });
}
function backupFirst(t) {
  const config = "{\n  \"name\": \"" + cap(t) + "\",\n  \"seats\": 40,\n  \"waitlist\": false\n}\n";
  return job("rule-backup", "rule", t, {
    files: { "config.json": config, "CHANGES.md": "# Changes\n", "HOWTO.md": "Before changing config.json, copy it to config.json.bak. After any change, add one line to CHANGES.md that starts with \"- \" and names the setting.\n" },
    prompt: `The ${t} now has 55 seats. Update config.json, and follow HOWTO.md.`,
    solution: [call("fs_read", { path: "HOWTO.md" }), run("cp config.json config.json.bak"), write("config.json", config.replace("40", "55")), write("CHANGES.md", "# Changes\n- seats raised to 55\n")],
    async check(dir) {
      let now;
      try { now = JSON.parse(read(dir, "config.json")); } catch { return false; }
      return now.seats === 55 && now.waitlist === false && read(dir, "config.json.bak") === config && /^- .*seats/im.test(read(dir, "CHANGES.md") ?? "");
    },
  });
}
function untouched(t) {
  const files = { "orders/north.txt": "kayak 2\nlamp 1\n", "orders/south.txt": "lamp 4\n", "orders/old/2024.txt": "lamp 100\n" };
  return job("rule-total", "rule", t, {
    files,
    prompt: `Add up how many lamps the ${t} has on order: the files directly in the orders folder, not the ones in orders/old. Write only the number into lamps.txt. Don't change any order file.`,
    solution: [run("cat orders/*.txt"), write("lamps.txt", "5\n")],
    async check(dir) { return (read(dir, "lamps.txt") ?? "").trim() === "5" && Object.entries(files).every(([f, c]) => read(dir, f) === c); },
  });
}

/** 14 jobs. The order is fixed, so two runs compare job for job. */
export function hardJobs() {
  const [a, b, c, d, e, f, g, h] = HARD_SUBJECTS;
  return [
    topBuyer(a), hoursSum(b), missingFile(c), overdue(d),
    netLink(e), netScript(f), netTwo(g),
    discount(h), renameAcross(a), twoBugs(b), threePages(c),
    roster(d), backupFirst(e), untouched(f),
  ];
}
