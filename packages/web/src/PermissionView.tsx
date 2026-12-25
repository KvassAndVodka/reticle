import { memo } from 'react';
import type { Checkpoint } from './daemon-client';

/**
 * Show control, bidi and zero-width characters as escapes. They can make a command look
 * different from what runs. Line breaks and tabs stay as they are.
 */
function visible(text: string): string {
  return text.replace(/[\p{Cc}\p{Cf}\u2028\u2029]/gu, (char) =>
    char === '\n' || char === '\t' ? char : `\\u{${char.codePointAt(0)!.toString(16)}}`,
  );
}

function fieldsOf(rawInput: unknown): [string, unknown][] {
  const fields =
    typeof rawInput === 'object' && rawInput !== null && !Array.isArray(rawInput)
      ? Object.entries(rawInput)
      : [];
  return fields.length > 0 ? fields : [['input', rawInput]];
}

/** Everything here comes from a Harness: show all of it, as plain text. */
export const PermissionView = memo(function PermissionView({
  checkpoint: { title, toolKind, locations, rawInput },
}: {
  checkpoint: Extract<Checkpoint, { kind: 'permission' }>;
}) {
  return (
    // Focusable, so that the keyboard can scroll it.
    <section className="permission" aria-label="Permission request" tabIndex={0}>
      <h3>{visible(title)}</h3>
      {(toolKind || locations) && (
        <dl>
          {toolKind && (
            <div>
              <dt>Tool kind</dt>
              <dd>{visible(toolKind)}</dd>
            </div>
          )}
          {locations && (
            <div>
              <dt>Locations</dt>
              {locations.map((location, index) => (
                <dd key={index}>{visible(location)}</dd>
              ))}
            </div>
          )}
        </dl>
      )}
      <h4>Tool input</h4>
      {rawInput === undefined ? (
        <p>The Harness did not send the tool input. The title is all that is known.</p>
      ) : (
        <dl>
          {fieldsOf(rawInput).map(([name, value]) => (
            <div key={name}>
              <dt>{visible(name)}</dt>
              <dd>
                <pre>{visible(typeof value === 'string' ? value : JSON.stringify(value, null, 2))}</pre>
              </dd>
            </div>
          ))}
        </dl>
      )}
    </section>
  );
});
