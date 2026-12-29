import type { LegalPage } from "./legal";
import { Layout, type Site } from "./pages";

/** The terms, privacy policy or refund policy. */
export const LegalTextPage = ({ site, page: { title, placeholder, sections } }: { site: Site; page: LegalPage }) => (
  <Layout site={site} title={`${title} | Llama`}>
    <article class="legal">
      <h1>{title}</h1>
      {placeholder && (
        <p class="notice">This is placeholder text, not legal advice. It will be replaced before Llama takes real payments.</p>
      )}
      {sections.map(({ heading, text }) => (
        <section>
          <h2>{heading}</h2>
          <p>{text}</p>
        </section>
      ))}
    </article>
  </Layout>
);
