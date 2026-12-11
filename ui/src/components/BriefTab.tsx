export function BriefTab({ brief }: { brief: string }) {
  return (
    <article aria-label="Task brief">
      <pre className="code-block">{brief || "No brief found."}</pre>
    </article>
  );
}
