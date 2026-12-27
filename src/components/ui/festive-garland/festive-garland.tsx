import styles from './festive-garland.module.scss';

const BULB_COUNT = 28;
const BULBS = Array.from({ length: BULB_COUNT }, (_, i) => i);

/**
 * Subtle twinkling string of holiday lights along the top edge of the app.
 */
export const FestiveGarland = () => (
  <div className={styles.garland} aria-hidden="true">
    <div className={styles.garland__wire} />
    <div className={styles.garland__bulbs}>
      {BULBS.map((i) => (
        <span
          key={i}
          className={`${styles.garland__bulb} ${styles[`garland__bulb_${i % 4}`]}`}
          style={{ animationDelay: `${((i * 0.37) % 2.4).toFixed(2)}s` }}
        />
      ))}
    </div>
  </div>
);

/**
 * Small crisp SVG Christmas tree with a glowing star for the header title.
 */
export const FestiveTree = () => (
  <svg
    className={styles.tree}
    viewBox="0 0 24 24"
    width="22"
    height="22"
    fill="none"
    aria-hidden="true"
  >
    <rect x="10.5" y="19" width="3" height="3.5" rx="0.6" fill="#8b5a2b" />
    <path d="M12 4.5L5.5 13h13L12 4.5z" fill="#168053" />
    <path d="M12 8.5L4.5 16.5h15L12 8.5z" fill="#1b9662" />
    <path d="M12 12.5L3.5 19.5h17L12 12.5z" fill="#1faf73" />
    <circle cx="10" cy="14" r="1.1" fill="#ff595e" />
    <circle cx="14.5" cy="16.8" r="1.1" fill="#ffca3a" />
    <circle cx="8.8" cy="17.6" r="1" fill="#4ea8de" />
    <path
      d="M12 1.2l.85 1.72 1.9.28-1.38 1.34.33 1.9L12 5.55l-1.7.89.33-1.9L9.25 3.2l1.9-.28L12 1.2z"
      fill="#ffca3a"
    />
  </svg>
);
