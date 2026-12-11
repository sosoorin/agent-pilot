export function BriefTab({ brief }: { brief: string }) {
  return <pre className="code-block">{brief || "No brief found."}</pre>;
}
