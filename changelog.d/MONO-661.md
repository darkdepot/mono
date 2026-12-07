Host verification and collections for other attempts in the same orchestrator root now take turns. Settlement repairs owner permissions, restores changed receipt history across covered evidence roots, and quarantines new receipts. Evidence that still cannot be checked or restored keeps the run failed and open for recovery. Receipts with the same collection ID are matched to their attempt pins.

An unreadable head receipt backed exclusively by another attempt's history in the same evidence root no longer blocks host verification or editorial task changes. Host verification checks any newly readable copy against the original history bytes. Editorial task changes use history receipts as candidates and check any matching mutable copy for conflicts.

The live gate and its collector retain the original verification snapshot in memory. Changes to the on-disk marker fail verification, and settlement still restores covered evidence from that snapshot.

Host verification binds each pinned evidence path to the real directory captured at opening. A changed binding fails verification, and settlement stays with the original directory.
