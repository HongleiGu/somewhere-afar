import { useEffect, useState } from "preact/hooks";
import DOMPurify from "dompurify";
import { marked } from "marked";
import { status, sync, view } from "../store.ts";

/** The digest list; `id` opens one (defaults to the newest). */
export function Digests({ id }: { id?: string }) {
  const list = Object.values(view.value.digests).sort((a, b) => b.date.localeCompare(a.date) || b.created_at.localeCompare(a.created_at));
  const open = id ?? list[0]?.digest_id;
  const offline = status.value !== "live";

  if (!list.length) {
    return (
      <section>
        <p class="muted">No digests yet. The paper scout writes one each morning.</p>
      </section>
    );
  }
  return (
    <section class="digests">
      <nav class="digest-list">
        {list.slice(0, 60).map((d) => (
          <a key={d.digest_id} href={`#/digests/${encodeURIComponent(d.digest_id)}`} class={d.digest_id === open ? "on" : ""}>
            <span>{d.date}</span> {d.title}
          </a>
        ))}
      </nav>
      {open && <DigestBody id={open} offline={offline} />}
    </section>
  );
}

function DigestBody({ id, offline }: { id: string; offline: boolean }) {
  const [html, setHtml] = useState<string | null | undefined>(undefined);
  useEffect(() => {
    let gone = false;
    setHtml(undefined);
    void sync.digestBody(id).then(async (md) => {
      if (gone) return;
      // Digests are written by our own agent, but they quote paper titles and abstracts: sanitize anyway.
      setHtml(md === null ? null : DOMPurify.sanitize(await marked.parse(md)));
    });
    return () => void (gone = true);
  }, [id, offline]);

  if (html === undefined) return <p class="muted">Loading…</p>;
  if (html === null) return <p class="muted">{offline ? "Not cached on this device yet. It loads when the hub is reachable." : "Couldn't load it."}</p>;
  return <article class="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
