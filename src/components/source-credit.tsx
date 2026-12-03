/**
 * Credit for a catalog row whose source's licence asks for it. OpenStreetMap
 * data is under the Open Database License, which asks for this line wherever
 * the data is shown.
 */
export function SourceCredit({ source }: { source?: string | null }) {
  if (source !== "osm") return null;
  return (
    <p className="text-xs text-muted">
      Place details ©{" "}
      <a href="https://www.openstreetmap.org/copyright" target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">
        OpenStreetMap
      </a>{" "}
      contributors
    </p>
  );
}
