import styles from './HowToUse.module.css';

const STEPS: { icon: string; title: string; text: string }[] = [
  { icon: '🚚', title: 'Add a vehicle', text: 'Pick a road, then tap Truck, Forklift or Staff car. Watch the light turn green for it.' },
  { icon: '🚑', title: 'Send an ambulance', text: 'It always goes first: the lights clear safely, then its road turns green.' },
  { icon: '🟢', title: 'Watch them go', text: 'On green, cars drive across by themselves — ambulances first. “Let one through” sends one right away.' },
  { icon: '👷', title: 'Take control', text: 'Hold a road green yourself. “Back to automatic” hands control back.' },
];

/** Short first-visit guide. The lights run by themselves; these are the only actions a newcomer needs. */
export function HowToUse({ onClose }: { onClose: () => void }) {
  return (
    <section className={`card ${styles.box}`} aria-labelledby="howto-title">
      <div className={styles.head}>
        <div>
          <h2 id="howto-title">👋 How to use</h2>
          <p>The traffic lights run by themselves. Try these to see them react:</p>
        </div>
        <button type="button" className="btn btn-sm btn-soft" onClick={onClose}>
          Got it
        </button>
      </div>
      <ol className={styles.steps}>
        {STEPS.map((s, i) => (
          <li key={s.title} className={styles.step}>
            <span className={styles.num} aria-hidden>
              {i + 1}
            </span>
            <span className={styles.icon} aria-hidden>
              {s.icon}
            </span>
            <div>
              <strong>{s.title}</strong>
              <p>{s.text}</p>
            </div>
          </li>
        ))}
      </ol>
      <p className={styles.foot}>
        Further down: <strong>Safety tests</strong> (one-click stress test, controller faults) and the <strong>Activity</strong> log. <strong>Advanced</strong> (top right) adds engineer details.
      </p>
    </section>
  );
}
