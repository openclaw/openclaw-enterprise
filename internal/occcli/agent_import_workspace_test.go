package occcli

import (
	"archive/tar"
	"bytes"
	"compress/gzip"
	"context"
	"encoding/json/v2"
	"errors"
	"io"
	"os"
	"path/filepath"
	"testing"
)

// Ordinary settings scans accept tar padding; workspace review requires the
// pinned backup writer's two-block terminator exactly. Use non-aligned data
// so a member's padding cannot be mistaken for either end block.
func TestWorkspaceReviewTarTerminator(t *testing.T) {
	var archive bytes.Buffer
	w := tar.NewWriter(&archive)
	if err := w.WriteHeader(&tar.Header{Name: "backup/data", Size: 3, Mode: 0600}); err != nil {
		t.Fatal(err)
	}
	if _, err := io.WriteString(w, "abc"); err != nil {
		t.Fatal(err)
	}
	if err := w.Close(); err != nil {
		t.Fatal(err)
	}
	data := archive.Bytes()
	for _, tc := range []struct {
		name string
		end  []byte
		ok   bool
	}{
		{"complete", data, true},
		{"missing", data[:len(data)-1024], false},
		{"one block", data[:len(data)-512], false},
		{"extra padding", append(bytes.Clone(data), make([]byte, 512)...), false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var compressed bytes.Buffer
			z := gzip.NewWriter(&compressed)
			if _, err := z.Write(tc.end); err != nil {
				t.Fatal(err)
			}
			if err := z.Close(); err != nil {
				t.Fatal(err)
			}
			archive := filepath.Join(t.TempDir(), "backup.tar.gz")
			if err := os.WriteFile(archive, compressed.Bytes(), 0600); err != nil {
				t.Fatal(err)
			}
			visit := func(*tar.Header, io.Reader) error { return nil }
			if err := scanGatewayMembers(context.Background(), archive, visit); err != nil {
				t.Fatalf("ordinary scan: %v", err)
			}
			err := scanGatewayArchive(context.Background(), archive, true, visit)
			if tc.ok && err != nil || !tc.ok && !errors.Is(err, errWorkspaceTerminator) {
				t.Fatalf("workspace scan: %v", err)
			}
		})
	}
}

func TestWorkspaceReviewHTMLAttributes(t *testing.T) {
	for _, input := range []string{
		`<input @change="refresh">`,
		"<note\n [status] = ready #label />",
		`<note 2nd='Phase > 1' open?>`,
		`<note title="2 < 3" (summary)>`,
		`<note && assigned>`, // Operator-shaped names in a standalone tag.
	} {
		if !hasExcludedDocumentSyntax([]byte(input)) {
			t.Errorf("did not omit %q", input)
		}
	}
}

func TestWorkspaceReviewPairedComparisons(t *testing.T) {
	const three = "| Rule | Spare | Note |\n| --- | --- | --- |\n"
	const quoted = ">> Rule | Spare | Note\r\n> > --- | --- | ---\r\n"
	const four = "A | B | C | D\n--- | --- | --- | ---\n"
	const five = "A | B | C | D | E\n--- | --- | --- | --- | ---\n"
	const foldedCaption = "0<x && y>10\n* 50% **complete**\n  "
	const quotedSchedule = "> Limit | Notes\n> --- | ---\n> 0<x && y>10\n> * 50% **complete**\n>   Review resumes at 10:30."
	for _, input := range []string{
		quotedSchedule,
		foldedCaption + "The queue has 2 requests pending.",
		foldedCaption + "The next batch is 3.",
		foldedCaption + "2 batches finished; 75% were ready by 10:30am.",
		"0<x && y>10 +\n- 50% 3", // The pending bound needs this modulo expression, not a caption.
		"0<x && y>10\r\n1) Check the queue.",
		"0<x && y>10 +\r\n  1.25 *\n-.5",
		"0<x && y>max(2,\r\n\t+1.5)",
		"0<x && y>10 + 1. Check the queue.",
		"0<x && y>10 +\n-3 * scale",
		"0<x && y>10 +\n1234567890. Continue.",
		"Apply both limits: 0<x && y>10.",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n> \\| mask)",
		">> A | B\r\n> > --- | ---\r\n>> 0<a \\|\\| b>(10\r\n> > || max(mask | extra, limit))",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n>\n>   | (mask | extra))",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n>\n> | mask || limit)",
		"Bounds: 0<x && y>(10\n| mask | limit).",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2, factor | mask)",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n>\n> - max(2, factor | mask)",
		"A | B\n--- | ---\n0<x && y>max(2,\n- factor | mask)",
		"A | B\n--- | ---\n0<x && y>max(2,\nfactor | mask)",
		">> A | B | C\r\n> > --- | --- | ---\r\n>> 0<x \\|\\| y>10 +\r\n> > + max(2, (left || right))",
		"State | Limit\n--- | ---\nready | 0<x && y>10\n+ 2 * | pending\n0<a \\|\\| b>20 | ok",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 2 || mask",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2, a | b)\n> - 10%",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3",
		">> A | B\r\n> > --- | ---\r\n>> 0<x \\|\\| y>10 +\r\n> >\r\n>> -\tmax(2,\r\n> > \toffset) *\r\n>> \tfactor\r\n> >\r\n>> Notes follow.",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3\n> # Notes",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n>   -\t3\n>\n>      Notes.",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3\n> + 10%",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n# Next\nNotes follow.",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n  * max(2,\n    factor)\n\nNotes follow.",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n- Read the notes",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3 * factor",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 75 % capacity",
		"A | B\n--- | ---\n0<x && y>10 +\n+ .25E-2 *\n(2 + offset)\n\nNotes follow.",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3 *\nfactor\n\nreminders for the operator",
		"A | B\n--- | ---\n0<x && y>10\n\n- 2.5 GiB",
		"A | B\n--- | ---\n0<x && y>10\n\n+ 2 * 3\n\n| queued |",
		"A | B\n--- | ---\n0<x && y>10\n\n* 2\n ready | queued |",
		"A | B\n--- | ---\n0<x && y>10 +\n1.25\n",
		"A | B\n--- | ---\n0<x && y>10\n- Read this list",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n- 10%",
		"A | B\n--- | ---\n0<x && y>10 +\n +   3\n\t12)\t10%",
		"A | B\n--- | ---\n0<x && y>10 +\n- 3\n* 4 *",
		"A | B\n--- | ---\n0<x && y>10\n\n+ 2 * 3\n\n***",
		"A | B\n--- | ---\n0<x && y>10\n+ offset\n\n* 3\n\n---",
		"A | B\n--- | ---\n0<x && y>10\n\n===",
		"A | B\r\n--- | ---\r\n0<x && y>10\r\n \t\r\n> * * *",
		"A | B\n--- | ---\n" + `0<x \|\| y>10` + "\n---",
		"> A | B\r\n> --- | ---\r\n> 0<x && y>=2\r\n> * * *",
		"Limit | Notes\n--- | ---\n" + `0<x \|\| y>10` + "\n" + `0<a \|\| b>20`,
		"> A | B\r\n> --- | ---\r\n> plain\r\n> another\r\n" + `> 0<x \|\| y>10`,
		"| Limit | Notes |\n| --- | --- |\n" + `| 0<x \|\| y>10 | queued |`,
		"> Limit | Notes\r\n> :--- | ---:\r\n> 1<a\r\n" + `> \|\| (mask \| bits)>0 | queued`,
		"| Rule | Next |\n| --- | --- |\n" + `| 1<a \|\| b>2; 3<c \|\| d>4 | done |`,
		"| Latency |\n| --- |\n| 0<x && y>10 |",
		" A \\| B | Rule \r\n :--- | ---: \r\n queued | 0<x || y>=max(2, 4)\t|\r\n",
		"| 0<x && y>10 | Next |\n| --- | --- |\n| queued | slow |",
		"Limit | State\n--- | ---\n0<x && y>10|(queued or busy)\n0<x && y>12|retry",
		"| Limit |\n| --- |\n| 0<x && y>10\n| retry |",
		"| Limit |\n| --- |\n0<x && y>10\n| retry |",
		"State | Limit\n--- | ---\nready | 0<x && y>10\n+ 2 * | pending", // The next row has an internal separator.
		"| Limit |\n| --- |\n| 0<x && y>10 |\n+ 2 *",
		"| Limit |\n| --- |\n| 0<x\n|| y>10 |",        // A leading logical OR continues the expression.
		"A \\\\| B\n--- | ---\n0<x && y>10 | retry |", // An even backslash run leaves the separator active.
		"| Limit | Notes |\n| --- | --- |\n| 0<x && y>10 ||",
		"Limit | Notes\n:--- | ---:\n0<x || y>10||\n", // Logical OR and an empty final cell in one row.
		"|| Limit | Notes |\n| --- | --- | --- |\n|| 0<x && y>10 | (retry now) |",
		"Limit | Spare | Notes\n--- | :---: | ---:\n0<x && y>10||(wait for disk)",
		"> | Limit |\n> | :---: |\n> | 0<x && y>10 |\n",
		">> | Limit |\r\n> > | ---: |\r\n>> | 0<x\r\n> > || y>10 |", // The connector stays inside this quote.
		"Rule | Spare | Notes\n--- | --- | ---\n0<x && y>(mask || fallback)||(wait for disk)",
		"| Limit | Notes |\n| --- | --- |\n| 0<x && y>10\n|| mask * 2 ||", // Continue OR but close with an empty cell.
		three + "| 0<x && y>10 || fallback || (wait for disk) |",
		three + "| (wait for disk) || 0<x && y>10 || fallback |",
		three + "| 0<x && y>10 || (wait for disk) || (mask || paused) |",
		quoted + ">> 0<x || y>=10 || mask || standby || (retry the queue)",
		// Four columns need one border pair and one internal pair, not both borders.
		four + "|| (wait for disk) || 0<x && y>10 || fallback ||",
		five + "| 0<x && y>10 || fallback |||| (wait for disk) |",
		// Both comparisons retain their own ORs; two other pairs delimit empty cells.
		five + "| 0<x && y>10 || fallback || (wait for disk) || 1<a || b>max(1,2) || standby |",
		"Outside the window: now<start||now>end.",
		"Warn when depth<minimum\n|| height>maximum.",
		"Apply both limits: 0<x && y>=10.",
		"Outside the window: now<start || now>=end.",
		"Check bounds: -12<temperature\n\t&& margin >= -2.5.",
		"Check the positive bound: start<now && now>=+10.",
		"Ratio: 0<x && margin > .5.",
		"Bounds: 0<x && (margin >= 10).",
		"Alternate: -2<score\n\t|| (marge) >= (-.25).",
		"Nested: start<now && ((+métrique) >= ( +.75 )).",
		"Limits: low<level && level > (cutoff + delta).",
		"Bounds: 0<x && (margin >= 1e+3).",
		"Tolerance: low<sample || ((ratio) > (-.75E-2)).",
		"Range: -2<score || (+1.25E+2) > (-.5).",
		"Distance: 0<x && (length >= +2.4e6).",
		"Ratio: low<sample && (.25e-1 >= (-3.E2)).",
		"Capacity: 0<x && (margin >= 1_000).",
		"Queues: low<sample || (2nd-limit >= 2faEnabled).",
		"Tolerance: low<sample || ((ratio) > (-.12_50E+3)).",
		"Limits: low<x && (1east >= 2.5_75).",
		"Buckets: low<x && (2_west >= 1.2east).",
		"Queues: 0<x && (margin >= 12_items).",
		"Queues: low<x && (1e_mail >= _1_000).", // Name, not a decimal or an exponent.
		"Limits: low<x && (.west >= __east).",
		"Signal: 0<x && (+1_250.12_50e-2) >= 1east.",
		"Range: low<x && (.1_25e-1_0 >= 0).",
		"Limits: 0<x && (2faEnabled) >= (-1_000.0_25).",
		"Use this rule, 0<x && delay >= 1e-3:",
		"Ranges: 0<x && delay >= 1e-3:next step.",
		"Wait: 0<x && delay >= 1e-3...then continue.",
		"Next: 0<x && delay >= 1e-3.Now retry.",
		"Alternatives: 0<x && delay >= 1e-3…then wait; 0<x && rate > 2E+4—continue.",
		"Units: 0<x && (2nd:queue >= 12_items.per-hour), then wait.",
		"Latency: 0<x && delay >= (max(limit, offset)^2): continue.",
		"Waiting: min<load || rate > +.75E-2...",
		"If min<load || retries > 2E+4: check the queue.",
		"Signal: 0<x && delay >= .25e+3. Proceed.",
		"Signal: 0<x && delay >= -1_000.25E-2, then wait.",
		"Signal: 0<x && (rate >= 1e-3): wait.",
		"Signal: 0<x && (2nd:queue.level >= 12_items.per-hour).",
		"Signal: 0<x && delay >= ((1e-3 + delta) / count): wait.",
		"0<x && elapsed > (timeout ** 2).",
		"Choose if low<sample || ticks >= (max(base, delta)//-2).",
		"Wait if min<load || flags > ((active && ready) || paused).",
		"0<x && ((elapsed) > (budget ** (-.12_50E+3))).",
		"0<x && (elapsed) > (sample() != limit).",
		"0<x && ticks > (cycles >> 2).",
		"0<x && ticks > (base ** +.25e-2).",
		"0<x && (elapsed > timeout + 2).",
		"low<sample || (rate >= max(base, drift) ** 2).",
		"min<load && ((ticks) > (delay + (offset * 2)) / count).",
		"0<x && (elapsed + 2 > timeout).",
		"low<sample || max(base, drift) ** 2 >= limit.",
		"min<load && (ticks + -.5E-2) * scale >= budget + 2 * factor.",
		"0<x && (max(base, ticks()) + 2) >= limit * (base - .25).",
		"0<x && (cycles >> 2) >= (2 * count).",
		"0<x && ((.west + 2nd-limit) >= 2faEnabled + 1e-3): check the queue.",
		"0<x && elapsed >= timeout + 2!",
		"0<x && elapsed >= timeout + 2?",
		"0<x && elapsed >= timeout + 2, then continue.",
		"0<x && elapsed > timeout (see queue notes).",
		"0<x && elapsed > timeout\n- **Action:** Retry",
		"Rate: low<sample || rate >= max (base, drift) * 2 (during peak hours).",
		"min<load || (rate + 2 >= target)\r\n  + [ ] Recheck.",
		"0<x && elapsed >= timeout (d’après les notes, 50% of runs).",
		"0<x && elapsed >= max (base - 1, drift)\n- 2 * factor.",
		"0<x && elapsed >= timeout\n- _offset + 2.",
		"0<x && elapsed > timeout (voir (section 2)).",
		"0<x && elapsed > timeout (備考：再確認。).",
		"0<x && elapsed > timeout\r\n  * «Relancer une fois».",
		"0<x && elapsed > timeout (Check *disk!*).",
		"0<x && elapsed > timeout (Check *I/O* and **disk & queue**).",
		"0<x && elapsed > timeout\n- Check **disk & queue**.",
		"0<x && elapsed > timeout (Review, **storage** and [queues](notes.md)).",
		"0<x && elapsed > timeout (***Recheck*** the queue).",
		"0<x && elapsed > timeout (Check **2.5 GiB**).",
		"0<x && elapsed > timeout\n- Check *95%*, then *09:30*.",
	} {
		if hasExcludedDocumentSyntax([]byte(input)) {
			t.Errorf("omitted comparison %q", input)
		}
	}
	for _, input := range []string{
		foldedCaption + "2",
		foldedCaption + "The queue has 2 requests pending.\n  2 *",
		quotedSchedule + "\n\n<details open>",
		"0<x && y>10 +\n1) Check the queue.",
		"Label | status\n0<x && y>10 *\r\n \t21.\tCheck again.",
		"0<x && y>10 +\r7)\rContinue here.",
		"0<x && y>max(2,\n1) Check the queue.",
		"0<x && y>10 +\n\t9.\nCheck again.",
		"0<x && y>10\n1) <details open>",
		"0<x && y>10 +\n# Next\n2",
		"0<x && y>10. Form: <input [name]=summary>",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n> | mask | limit)",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n> | mask | limit) |",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n>\n> | mask | limit)",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n> | mask)",
		"Rule | Note | End\r\n:--- | ---: | ---\r\n0<a && b>max(2, (base\r\n  | flag | cap))",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n> ||| mask | limit)",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n>>\t| mask | limit)",
		"> A | B\n> --- | ---\n> 0<x && y>(10\n> || mask)\n> <input disabled>",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2, factor | mask) | queued",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n>\n> - max(2, factor | mask) | queued",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2, factor |)",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2, factor |\nmask)",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2, factor | mask) *\n> - 3",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3 *\n> - 2",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3\n>   + 10%",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3\n>   > Notes",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3\n>\t# Notes",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> -\t3\n>   # Notes",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - max(2,\n>> factor)",
		"> A | B\n> --- | ---\n> 0<x && y>10 +\n> - 3 \\| mask",
		"A | B\n--- | ---\n0<x && y>10 +\n+ .25E-2 *\n(2 + offset)\nNotes follow.",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3 *\nfactor\nreminders for the operator",
		"> A | B\r\n> --- | ---\r\n> 0<x && y>10 +\r\n>\r\n> - 3\r\n>   reminders",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n  reminders for the operator",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n\n  > Read the notes",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3\n  - 2 reminders",
		"A | B\n--- | ---\n0<x && y>10 +\n\n-\n2",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3 *\n\n2",
		"A | B\n--- | ---\n0<x && y>10 +\n- max(3,\n+ 2)",
		"A | B\n--- | ---\n0<x && y>10 +\n- 3\n\n  + 10%",
		"A | B\n--- | ---\n0<x && y>10 +\n\n- 3 reminders",
		"A | B\n--- | ---\n0<x && y>10 +\n- 3. reminders",
		"A | B\n--- | ---\n0<x && y>10 +\n+ 95% of capacity",
		"A | B\n--- | ---\n0<x && y>10 +\n- 24h! Check again.",
		"A | B\n--- | ---\n0<x && y>10 +\n- 3 * factor\n<input disabled>",
		"A | B\n--- | ---\n0<x && y>10 +\n1. Read this list",
		"> A | B\r\n> --- | ---\r\n> 0<x && y>10 +\r\n> 21)\tRead the notes",
		"A | B\n--- | ---\n0<x && y>10 +\n\n12) Read the notes",
		"A | B\n--- | ---\n0<x && y>10 *\n+ Read the notes",
		"A | B\n--- | ---\n0<x && y>10\n\n+ 2 *\n3<a && b>20",
		"A | B\n--- | ---\n0<x && y>10\n\n+ 2 *\n> 3",
		"A | B\n--- | ---\n0<x && y>10\n\n+ 2 *\n1. Read this list",
		"A | B\n--- | ---\n0<x && y>10 *\n\n# Next\n2",
		"A | B\n--- | ---\n0<x && y>10 +\n---",
		"A | B\n--- | ---\n0<x && y>10\n---\n<input disabled>",
		"A | B\n--- | ---\n0<x && y>10\n/ 2 * ; 1<a && b>3", // A later comparison does not complete the unfinished product.
		"A | B\n--- | ---\nfirst\n- new list | not a table row\n" + `0<a \|\| b>20`,
		"| Rule | Next |\n| --- | --- |\n" + `| 0<x \\|\\| y>10 | queued |`,    // Literal backslashes.
		"| Rule | Next |\n| --- | --- |\n" + `| 0<x \| | \| y>10 |`,            // Different cells.
		"| Rule | Next |\n| --- | --- |\n" + `| 0<x \|\| y>(mask \|) | done |`, // Missing operand.
		"> | Rule |\n> | --- |\n> | 0<x\n" + `\|\| y>10 |`,                     // Outside the quote.
		"| Rule |\n| --- |\n" + `| 0<x \|\| y>10 <input title="now"> |`,
		"0<x && y>10 |",                            // Outside a table the pipe still needs an operand.
		"| Limit |\n| --- |\n| 0<x && y>10 ||",     // Logical OR is not a cell boundary.
		"| Limit |\n| --- |\n| 0<x && y>10 |||",    // A dangling OR before the outer pipe.
		three + "| 0<x && y>10 || fallback *||2 |", // The last cell cannot supply the missing factor.
		three + "| 0<x && y>10 *||2 || (wait for disk) |",
		three + "| queued || 0<x && y>10 || 1e+ |",
		three + "| 0<x && y>10 || max(2,) || (wait for disk) |",
		three + "| 0<x && y>10 || fallback || <x && ready>10 |", // No left operand in the new cell.
		quoted + "> > 0<x && y>10 || fallback || (wait for disk)\r\n>> <details open>",
		"Rule | Spare | Notes\n--- | --- | ---\n0<x && y>10 *||2",
		"Rule | Spare | Notes\n--- | --- | ---\n0<x && y>max(2,||4)",
		"| State | Limit |\n| --- | --- |\n| ready\n|| <x && y>10 |", // The empty first cell starts a new row.
		"> | Rule | Notes |\n> | --- | --- |\n> | 0<x && y>10\n> || mask * | next |",
		"> | Limit |\n> | --- |\n| 0<x && y>10 |", // A row outside the quote is not in its table.
		"> | Limit |\n>> | --- |\n>> | 0<x && y>10 |",
		"> | Limit |\n> | --- |\n> | 0<x && y>10 *\n2", // No factor from outside the quote.
		"> | Limit |\n> | --- |\n> | 0<x && y>10 |\n> | <details open> |",
		"| Limit | Next |\n| --- |\n| 0<x && y>10 |", // Mismatched header and divider.
		"| Limit |\n| --x |\n| 0<x && y>10 |",
		"| Limit |\n| --- |\n| 0<x && y>10\n+ 2 *\n", // No separator before the unfinished continuation.
		"| Limit |\n| --- |\n| 0<x && y>10\n|| 2 *",
		"| Limit |\n| --- |\n| 0<x && y>10\n\n+ 2 *",                   // Blank lines do not supply an endpoint outside quotes.
		"> | Limit |\n> | --- |\n> | <details\n> | next |",             // The original quote marker can close an actual tag.
		"State | Limit\n--- | ---\nready | 0<x && y>10 *\n2 | pending", // Do not take a factor from a new row.
		"| Limit |\n| --- |\n\n0<x && y>10 |",
		"A | B\n--- | ---\n0<x && y>max(2, | 4)",
		"A | B\n--- | ---\n0<x && y>10 *| 2",
		"A | B\n--- | ---\n0<x && y>10 | <details open>",
		"| Limit |\n| --- |\n| ok\n<x && ready>10 |", // Do not borrow a left operand across rows.
		`0<x && y>=10. Form: <note [limit]=">=10">`,
		"Form: <note && ready>=10",
		"Form: <x && (margin >= 10).", // Same suffix, but no left operand.
		"0<x && margin > .5. Later: <input @change=refresh>",
		"0<x && (margin >= 10). Draft: <note title=\"unfinished; <details open>",
		"0<x && margin > .",     // A decimal point alone is not a bound.
		"0<x && margin > .end",  // Nor is punctuation followed by a name.
		"0<x && (margin >= 10",  // A group started before the bound must close.
		"0<x && (margin) >= ()", // Empty parentheses are not an operand.
		"0<x && y> =10",         // A separated equals sign cannot start a bound.
		"0<x && y>=",            // Nor can a missing operand.
		"Form: <x && (margin >= 1e+3).",
		`0<x && (margin >= 1e+3). Later: <note [limit]="1e+3">`,
		"0<x && (margin >= 1e).",     // An exponent requires at least one digit.
		"0<x && margin >= .25E-.",    // An ungrouped bound has the same rule.
		"0<x && (1e+ 2) > 10.",       // The exponent cannot contain whitespace.
		"0<x && (margin >= (.E+3)).", // Nor can the exponent replace the mantissa.
		"Form: <x && (margin >= 1_000).",
		"Limits: low<sample || (2nd-limit >= 2faEnabled). Later: <input @change=\"refresh\">",
		"0<x && margin >= 1e+",
		"0<x && margin >= 1__000.",
		"0<x && margin >= 1_.25.",
		"0<x && margin >= 1._25.",
		"0<x && margin >= .12_5_.",
		"0<x && (1_e3) > 2.",
		"0<x && margin >= 1e_2.",
		"0<x && margin >= 1e+_2.",
		"0<x && margin >= 1e-foo.",
		"0<x && margin >= 1e2e.",
		"0<x && (._25) > 2.",
		"Form: <x && delay >= 1e-3:",
		"Use this rule, 0<x && delay >= 1e-3: see <details open>.",
		"0<x && delay >= 1e-:",
		"0<x && delay >= 1__000:",
		"0<x && delay >= 2E+4_...",
		"0<x && delay >= 2E+4.5:",
		"0<x && delay >= 2E+4._5:",
		"0<x && delay >= 2E+4items:",
		"0<x && delay >= 1e-3:continue <input @change=refresh>",
		"0<x && (1e-3:) >= 2.",
		"0<x && (1e-3...) >= 2.",
		"0<x && (delay >= 1e-3:)",
		"0<x && delay >= (1e-3:)",
		"0<x && delay >= (1e-3 + )",
		"0<x && delay >= (1e-3",
		"0<x && delay >= (1e-3 < cutoff)",
		"0<x && elapsed > (timeout **).",
		"0<x && elapsed > (timeout ** 2). Later: <details open>.",
		"0<x && elapsed > (timeout * * 2).",
		"0<x && elapsed > (timeout ** -.5E-).",
		"0<x && elapsed > (timeout ** -1__000).",
		"0<x && elapsed > (timeout ** ()).",
		"0<x && elapsed > (max(base,,2)).",
		"0<x && elapsed > (timeout ** 2 < limit).",
		"0<x && (elapsed > (timeout ** 2).",
		"0<x && (elapsed > timeout + ).",
		"0<x && (elapsed > timeout + 2",
		"0<x && (elapsed > timeout + 2). Later: <details open>.",
		"0<x && (elapsed > timeout + 2 < maximum).",
		"0<x && (elapsed > max(base,)).",
		"0<x && elapsed +> timeout.",
		"0<x && elapsed **>= timeout.",
		"0<x && max(base,) + 2 > timeout.",
		"0<x && max(base, drift > timeout).",
		"0<x && (elapsed + 2 > timeout.",
		"0<x && elapsed >= timeout +",
		"0<x && elapsed >= timeout ** -",
		"0<x && elapsed >= timeout * * 2.",
		"0<x && elapsed >= timeout + (limit * 2",
		"0<x && elapsed >= max(base,).",
		"0<x && elapsed >= timeout + .end.",
		"0<x && elapsed >= timeout + .25E-.",
		"0<x && elapsed >= timeout + <details open>.",
		"0<x && (elapsed + 2 > timeout). Later: <details open>.",
		"Form: <x && (elapsed + 2 > timeout).",
		"word<x && field=value>next",
		"word<x && field?name>next",
		"0<x && elapsed > max (base,) (see queue notes).",
		"0<x && elapsed > timeout\n- **Action:** Open <details open>.",
		"0<x && elapsed > timeout (see queue notes in <details open>).",
		"0<x && elapsed > timeout +\n- **Action:** Retry",
		"0<x && elapsed > timeout(see queue notes).",
		"0<x && elapsed > timeout (see queue notes",
		"0<x && elapsed > timeout + (see queue notes).",
		"0<x && (elapsed > timeout (see queue notes)).",
		"0<x && elapsed > max (base- drift) +",
		"0<x && elapsed > timeout\n- _offset +",
		"0<x && elapsed > timeout\n- 2 *",
		"0<x && elapsed > timeout - **Action:** Retry",
		"0<x && elapsed > timeout (see queue notes). Later: <details open>.",
		"Form: <x && elapsed > timeout (see queue notes).",
		"0<x && elapsed > max (base + drift notes).",
		"0<x && elapsed > max (base, drift notes).",
		"0<x && elapsed > max (base..).",
		"0<x && elapsed > timeout\n- **",
		"0<x && elapsed > timeout\n- (2 +).",
		"0<x && elapsed > timeout\n- scale *gain +",
		"0<x && elapsed > timeout\n- scale *gain*(2 +)",
		"0<x && elapsed > timeout\n- scale *gain*.25E-",
		"0<x && elapsed > timeout\n- scale *24h*(rate +)",
		"0<x && elapsed > timeout\n- scale *24* 2 +",
		"0<x && elapsed > timeout\n- scale *24* rate +",
		"0<x && elapsed > timeout\n- scale *24* rate *2*(base +)",
		"0<x && elapsed > timeout\n- scale *(2 +)*",
		"0<x && elapsed > timeout\n (Check **disk**)",
	} {
		if !hasExcludedDocumentSyntax([]byte(input)) {
			t.Errorf("did not omit markup %q", input)
		}
	}
}

func TestWorkspaceReviewIncompleteTags(t *testing.T) {
	for _, input := range []string{`<input @change="draft`, "<note open", "<note label=>"} {
		if hasExcludedDocumentSyntax([]byte(input)) {
			t.Errorf("treated incomplete syntax as a tag: %q", input)
		}
	}
	if !hasExcludedDocumentSyntax([]byte(`<note title="unfinished; <details open>`)) {
		t.Error("an incomplete tag must not hide a later complete tag")
	}
}

func TestWorkspaceReviewShellEnvironment(t *testing.T) {
	for _, tc := range []struct {
		name, env string
		accepted  bool
	}{
		{"vars only", `{"vars":{"LANG":"C"}}`, true},
		{"explicitly disabled", `{"shellEnv":{"enabled":false}}`, true},
		{"disabled with timeout and vars", `{"vars":{"LANG":"C"},"shellEnv":{"timeoutMs":923,"enabled":false}}`, true},
		{"zero timeout", `{"shellEnv":{"enabled":false,"timeoutMs":0}}`, true},
		{"maximum safe timeout", `{"shellEnv":{"enabled":false,"timeoutMs":9007199254740991}}`, true},
		{"enabled", `{"shellEnv":{"enabled":true}}`, false},
		{"missing enabled", `{"shellEnv":{"timeoutMs":0}}`, false},
		{"empty shell settings", `{"shellEnv":{}}`, false},
		{"nonboolean enabled", `{"shellEnv":{"enabled":"false"}}`, false},
		{"null settings", `{"shellEnv":null}`, false},
		{"nonobject settings", `{"shellEnv":false}`, false},
		{"unknown shell option", `{"shellEnv":{"enabled":false,"other":0}}`, false},
		{"negative timeout", `{"shellEnv":{"enabled":false,"timeoutMs":-1}}`, false},
		{"fractional timeout", `{"shellEnv":{"enabled":false,"timeoutMs":1.5}}`, false},
		{"unsafe timeout", `{"shellEnv":{"enabled":false,"timeoutMs":9007199254740992}}`, false},
		{"null timeout", `{"shellEnv":{"enabled":false,"timeoutMs":null}}`, false},
		{"string timeout", `{"shellEnv":{"enabled":false,"timeoutMs":"251"}}`, false},
		{"legacy direct string with disabled shell", `{"shellEnv":{"enabled":false},"LANG":"C"}`, true},
		{"legacy and current strings", `{"LANG":"C","vars":{"LANG":"C.UTF-8","LC_TIME":"C"}}`, true},
		{"nonstring direct value", `{"LANG":false}`, false},
		{"object outside reserved keys", `{"LANG":{"enabled":false}}`, false},
		{"flat variable with active shell", `{"LANG":"C","shellEnv":{"enabled":true}}`, false},
		{"flat shell control", `{"OPENCLAW_LOAD_SHELL_ENV":"1"}`, false},
		{"normalized flat layout key", `{"\ufeff home ":"/other","vars":{"LANG":"C"}}`, false},
		{"legacy layout selector", `{"clawdbot_state_dir":"/other"}`, false},
		{"nonobject vars", `{"shellEnv":{"enabled":false},"vars":[]}`, false},
		{"nonstring variable", `{"shellEnv":{"enabled":false},"vars":{"LANG":false}}`, false},
		{"explicit shell env variable", `{"shellEnv":{"enabled":false},"vars":{"OPENCLAW_LOAD_SHELL_ENV":"1"}}`, false},
		{"normalized layout variable", `{"shellEnv":{"enabled":false},"vars":{"\ufeff home ":"/other"}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var env map[string]any
			if err := json.Unmarshal([]byte(tc.env), &env); err != nil {
				t.Fatal(err)
			}
			err := checkWorkspaceConfig(map[string]any{"env": env}, workspaceManifest{})
			if tc.accepted && err != nil || !tc.accepted && !errors.Is(err, errWorkspaceLayout) {
				t.Fatalf("workspace layout: %v", err)
			}
		})
	}
}

func TestWorkspaceReviewAuthoredRoster(t *testing.T) {
	// checkLayout has already matched the canonical roots before the config is read.
	var manifest workspaceManifest
	if err := json.Unmarshal([]byte(`{"paths":{"workspaceDirs":["/home/example/.openclaw/workspace"],"agentRoots":[{"agentId":"main","sourcePath":"/home/example/.openclaw/agents/main/agent"}]}}`), &manifest); err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, agents string
		accepted     bool
	}{
		{"absent entries", `{}`, true},
		{"empty entries", `{"entries":{},"defaults":{"workspace":"~/.openclaw/workspace"}}`, true},
		{"explicit main", `{"ownership":"explicit","entries":{"main":{}}}`, true},
		{"normalized main", `{"entries":{" MAIN ":{"agentDir":"~/.openclaw/agents/main/agent"}}}`, true},
		{"null entries", `{"entries":null}`, false},
		{"array entries", `{"entries":[]}`, false},
		{"malformed main", `{"entries":{"main":null}}`, false},
		{"other agent", `{"entries":{"main-":{}}}`, false},
		{"colliding keys", `{"entries":{"Main":{},"main":{}}}`, false},
		{"absent explicit roster", `{"ownership":"explicit"}`, false},
		{"empty explicit roster", `{"ownership":"explicit","entries":{}}`, false},
		{"legacy roster", `{"entries":{},"list":[]}`, false},
		{"custom default workspace", `{"entries":{},"defaults":{"workspace":"~/other"}}`, false},
		{"custom main directory", `{"entries":{"main":{"agentDir":"~/other"}}}`, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var agents map[string]any
			if err := json.Unmarshal([]byte(tc.agents), &agents); err != nil {
				t.Fatal(err)
			}
			err := checkWorkspaceConfig(map[string]any{"agents": agents}, manifest)
			if tc.accepted && err != nil || !tc.accepted && !errors.Is(err, errWorkspaceLayout) {
				t.Fatalf("workspace layout: %v", err)
			}
		})
	}
}
