"""unit-albatross chain geometry (TEST_POLICY): 32-block batches, 4 per epoch."""

GENESIS = 200
BLOCKS_PER_BATCH = 32
BLOCKS_PER_EPOCH = 128


def next_macro(height: int) -> int:
    """First macro (batch-boundary) height at or after `height`."""
    return GENESIS + BLOCKS_PER_BATCH * -(-(height - GENESIS) // BLOCKS_PER_BATCH)


def next_election(height: int) -> int:
    """First election (epoch-boundary) height at or after `height`."""
    return GENESIS + BLOCKS_PER_EPOCH * -(-(height - GENESIS) // BLOCKS_PER_EPOCH)
