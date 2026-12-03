import { Fragment } from "react";

/** http(s) addresses in running text; trailing punctuation stays outside the link. */
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'()[\]{}]+[^\s<>"'()[\]{}.,;:!?]/gi;

/**
 * Plain text with its web addresses made into links. Only http and https
 * addresses become links, and they open in a new tab without passing on
 * where they came from.
 */
export function LinkedText({ text }: { text: string }) {
  const parts: (string | { url: string })[] = [];
  let last = 0;
  for (const match of text.matchAll(URL_PATTERN)) {
    const start = match.index ?? 0;
    if (start > last) parts.push(text.slice(last, start));
    parts.push({ url: match[0] });
    last = start + match[0].length;
  }
  if (last < text.length) parts.push(text.slice(last));

  return (
    <>
      {parts.map((part, i) =>
        typeof part === "string" ? (
          <Fragment key={i}>{part}</Fragment>
        ) : (
          <a
            key={i}
            href={part.url}
            target="_blank"
            rel="noopener noreferrer nofollow"
            className="break-all font-medium text-accent underline underline-offset-2"
          >
            {part.url}
          </a>
        ),
      )}
    </>
  );
}
