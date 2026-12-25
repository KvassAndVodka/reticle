import { isValidElement, memo, useId, useMemo, type ReactNode } from 'react';
import { render } from 'pele';
import Markdown, { type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';

function Mermaid({ source }: { source: string }) {
  // Two diagrams must not share SVG ids, and useId() adds characters that `url(#id)` cannot hold.
  const idPrefix = `pele-${useId().replace(/\W/g, '')}-`;
  const { svg, error } = useMemo(() => {
    try {
      return { svg: render(source, { links: false, images: false, idPrefix }).svg };
    } catch (err) {
      return { error: err instanceof Error ? err.message : String(err) };
    }
  }, [source, idPrefix]);

  if (svg === undefined) {
    return (
      <div className="diagram-error">
        <p className="error">Could not draw this diagram: {error}</p>
        <pre>{source}</pre>
      </div>
    );
  }
  // Pele escapes diagram text, and the options above remove links and images.
  return <div className="diagram" dangerouslySetInnerHTML={{ __html: svg }} />;
}

/** A Plan comes from a Harness: it must not load anything remote or replace the app. */
const components: Components = {
  a: ({ href, children }) => (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ),
  img: ({ alt }) => <em>[Image not loaded{alt ? `: ${alt}` : ''}]</em>,
  pre: ({ children }) => {
    if (isValidElement<{ className?: string; children?: ReactNode }>(children)) {
      const { className, children: source } = children.props;
      if (className === 'language-mermaid') return <Mermaid source={String(source)} />;
    }
    return <pre>{children}</pre>;
  },
};

const remarkPlugins = [remarkGfm];

/** Memoized: the app renders on every keystroke and output chunk, and parsing a Plan is slow. */
export const PlanView = memo(function PlanView({ plan }: { plan: string }) {
  return (
    // Focusable, so that the keyboard can scroll it.
    <section className="plan" aria-label="Plan" tabIndex={0}>
      <Markdown remarkPlugins={remarkPlugins} components={components}>
        {plan}
      </Markdown>
    </section>
  );
});
