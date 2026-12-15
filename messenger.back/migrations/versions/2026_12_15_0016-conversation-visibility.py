"""Store per-member chat visibility and blocks."""

import sqlalchemy as sa
from alembic import op

revision = "c6d7e8f9a0b1"
down_revision = "s5b6c7d8e9f0"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("conversation_members", sa.Column("hidden_at", sa.DateTime(timezone=True)))
    op.add_column("conversation_members", sa.Column("blocked_at", sa.DateTime(timezone=True)))


def downgrade() -> None:
    op.drop_column("conversation_members", "blocked_at")
    op.drop_column("conversation_members", "hidden_at")
