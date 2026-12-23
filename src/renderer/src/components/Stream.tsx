import type { Flow } from '../lib/flow'

/**
 * Words streaming in from the right to whatever is on the left. They are stock words drawn by the styles, never anyone's
 * text. Decorative: the text beside it says what is happening. Nothing at all while nothing flows.
 */
export function Stream({ flow }: { flow: Flow }) {
  if (flow === 'still') return null
  return (
    <span className={`stream ${flow}`} aria-hidden="true">
      <i className="stream-raw" />
      <i className="stream-clean" />
      <i className="stream-slot" />
    </span>
  )
}
