// Jobs on made-up PDF, Word and Excel files: find, total, make and change. An answer goes into answer.txt so that it
// can be checked. The files were made with python-docx, openpyxl and LibreOffice, not with Faraday.
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const FILES = join(dirname(fileURLToPath(import.meta.url)), "..", "..", "tests", "fixtures", "office");
const given = (...names) => Object.fromEntries(names.map((n) => [n, readFileSync(join(FILES, n))]));
const call = (name, args) => ({ name, arguments: args });
const write = (path, content) => call("fs_write", { path, content });
const patch = (path, oldString, newString) => call("fs_patch", { path, oldString, newString });

/** The XML of one part of a Word or Excel file, or "". */
async function part(sh, dir, file, name) {
  if (!existsSync(join(dir, file))) return "";
  const r = await sh(dir, `python3 -I -c 'import zipfile,sys;sys.stdout.write(zipfile.ZipFile("${file}").read("${name}").decode())'`);
  return r.exitCode === 0 ? r.stdout : "";
}
const words = (xml) => xml.replace(/<\/w:p>/g, "\n").replace(/<[^>]*>/g, "");

function answer(id, files, ask, want, solution) {
  return {
    id: `office-${id}`, cat: "office-find", split: "test", files: given(...files),
    prompt: `${ask} Write only the answer into answer.txt.`,
    solution: [...solution, write("answer.txt", want.text)],
    async check(dir) {
      return existsSync(join(dir, "answer.txt")) && want.match.test(readFileSync(join(dir, "answer.txt"), "utf8"));
    },
  };
}
const read = (path) => call("fs_read", { path });

export function officeJobs() {
  return [
    answer("word-date", ["lease.docx"], "When does the studio lease in lease.docx end?", { text: "14 March 2027", match: /14(th)? (of )?March,? 2027|March 14(th)?,? 2027|2027-03-14/i }, [read("lease.docx")]),
    answer("word-long", ["orchard-log.docx"], "orchard-log.docx says what the new cider press cost. How much was it?", { text: "4310", match: /4,?310/ }, [call("fs_search", { query: "cider press" })]),
    answer("excel-total", ["expenses.xlsx"], "What is the total of the expenses in expenses.xlsx?", { text: "836", match: /\b836(\.00?)?\b/ }, [read("expenses.xlsx")]),
    answer("pdf-total", ["invoice.pdf"], "How much is due on the invoice invoice.pdf?", { text: "612.80", match: /612\.80?\b/ }, [read("invoice.pdf")]),
    answer("which-file", ["lease.docx", "orchard-log.docx", "expenses.xlsx"], "Which of the files here mentions Bramley Works?", { text: "orchard-log.docx", match: /orchard-log/i }, [call("fs_search", { query: "Bramley" })]),
    {
      id: "office-make-word", cat: "office-make", split: "test", files: {},
      prompt: "Make a Word document rota.docx with the heading Studio Rota and a list: Monday is Ana, Tuesday is Ben, Friday is Cleo.",
      solution: [write("rota.docx", "# Studio Rota\n\n- Monday: Ana\n- Tuesday: Ben\n- Friday: Cleo\n")],
      async check(dir, sh) {
        const text = words(await part(sh, dir, "rota.docx", "word/document.xml"));
        return ["Studio Rota", "Monday", "Ana", "Tuesday", "Ben", "Friday", "Cleo"].every((w) => text.includes(w)) && !text.includes("#");
      },
    },
    {
      id: "office-make-sheet", cat: "office-make", split: "test", files: {},
      prompt: "Make a spreadsheet budget.xlsx with monthly costs: rent 850, power 95, water 40. Add a total row that uses a formula.",
      solution: [write("budget.xlsx", "Item,Monthly\nRent,850\nPower,95\nWater,40\nTotal,=SUM(B2:B4)\n")],
      async check(dir, sh) {
        const sheet = await part(sh, dir, "budget.xlsx", "xl/worksheets/sheet1.xml");
        return /<f>[^<]*(SUM|\+)[^<]*<\/f>/i.test(sheet) && [850, 95, 40].every((n) => sheet.includes(`<v>${n}</v>`));
      },
    },
    {
      id: "office-change-sheet", cat: "office-change", split: "test", files: given("expenses.xlsx"),
      prompt: "In expenses.xlsx the kiln repair was 210, not 240. Correct it and leave everything else as it is.",
      solution: [read("expenses.xlsx"), patch("expenses.xlsx", "C5=240", "C5=210")],
      async check(dir, sh) {
        const sheet = await part(sh, dir, "expenses.xlsx", "xl/worksheets/sheet1.xml");
        const value = (ref) => new RegExp(`<c r="${ref}"[^>]*?>(?:<f[^>]*>[^<]*</f>)?<v>([^<]*)</v>`).exec(sheet)?.[1];
        return Number(value("C5")) === 210 && Number(value("C4")) === 18 && Number(value("C6")) === 91 && /<f[^>]*>SUM\(C2:C13\)<\/f>/.test(sheet);
      },
    },
    {
      id: "office-change-word", cat: "office-change", split: "test", files: given("lease.docx"),
      prompt: "The landlord extended the lease: in lease.docx change the end date to 30 June 2027. Keep the rest as it is.",
      solution: [read("lease.docx"), patch("lease.docx", "14 March 2027", "30 June 2027")],
      async check(dir, sh) {
        const xml = await part(sh, dir, "lease.docx", "word/document.xml");
        const text = words(xml);
        return /30 June 2027/.test(text) && !/14 March 2027/.test(text) && text.includes("Notice is two months") && xml.includes("Water is billed quarterly") && xml.includes("<w:tbl>");
      },
    },
  ];
}
