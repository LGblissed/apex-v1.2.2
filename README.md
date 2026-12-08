# APEX

APEX is a read-only tool for reviewing Phoenix perpetual trades on Solana. It shows how the price moved after each trade and what drove the position's change in value over the full trading window.

## Open the demo

On GitHub, open [markout-standalone.html](./markout-standalone.html) and click **Download raw file**. Open the saved file in your browser. The demo works offline with no wallet, account, or installation. You can also choose **Code → Download ZIP**, extract it, and open the same HTML file.

## The first minute

1. **Replay** opens a synthetic SOL case. **Markout after entry fees** (−109.27 basis points, about −1.09% of the amount traded) summarizes how prices moved shortly after the two fills, plus the cost of entering the trades. **Net marked change** (+179.00 USDC) measures the change in the position's value across the full window, including fees and funding. Prices can move against the trades right after they fill while the position still gains value over the full window.
2. Click **Inspect fill evidence**, then **Next fill** to inspect both fills. Compare each fill price and time with the reference price and time APEX used.
3. Scroll to **What moved the window** to see how execution, position value, fees, and funding add up to the net total.

## Source and tests

The fill comparison uses observed reference prices at or before the target time. The window calculation values the position using its own start and end prices. The synthetic case demonstrates both calculations without using a trader's records.

From the repository root, use Node.js 22+ and Python 3 to run the tests and rebuild the standalone. The rebuild writes to a separate file.

```sh
npm test
npm run test:oracle
python -I -B test/reference.py
node scripts/build-offline.mjs ../apex-rebuilt.html
```

Compare the rebuilt file's SHA-256 with [SHA256SUMS.txt](SHA256SUMS.txt). APEX is released under the [MIT license](LICENSE).

Lautaro Grondona coordinated development with AI assistance in implementation, testing, documentation, and review. Phoenix API formats and Solana Explorer are third-party interfaces.
