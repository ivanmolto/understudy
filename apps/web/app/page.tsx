import { Wordmark } from "./_brand/wordmark";

// Placeholder until we replace it with the live stage read from ENS.
export default function Home() {
  return (
    <main
      style={{
        minHeight: "100vh",
        display: "grid",
        placeItems: "center",
        padding: 24,
        textAlign: "center",
      }}
    >
      <div style={{ maxWidth: 560 }}>
        <h1 style={{ margin: "0 0 16px", fontWeight: "inherit" }}>
          <Wordmark size={48} />
        </h1>
        <p style={{ fontSize: 20, margin: "0 0 24px" }}>When your agent goes down, the show goes on.</p>
        <p className="muted" style={{ fontSize: 14, margin: 0 }}>
          The live stage opens here soon.
        </p>
      </div>
    </main>
  );
}
