"""Track scheduled delivery, protect media and support optimistic editing."""

import sqlalchemy as sa
from alembic import op

revision = "s5b6c7d8e9f0"
down_revision = "n4b5c6d7e8f9"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column(
        "scheduled_messages", sa.Column("revision", sa.Integer(), nullable=False, server_default="1")
    )
    op.add_column(
        "scheduled_messages", sa.Column("attempts", sa.Integer(), nullable=False, server_default="0")
    )
    op.add_column("scheduled_messages", sa.Column("retry_at", sa.DateTime(timezone=True)))
    op.add_column("scheduled_messages", sa.Column("error_code", sa.String(128)))
    op.add_column("scheduled_messages", sa.Column("message_id", sa.Uuid()))
    op.create_index(
        "ix_scheduled_messages_author",
        "scheduled_messages",
        ["organization_id", "sender_id", "send_at"],
        postgresql_where=sa.text("status in ('pending','failed')"),
    )
    op.create_table(
        "scheduled_media",
        sa.Column(
            "scheduled_id",
            sa.Uuid(),
            sa.ForeignKey("scheduled_messages.id", ondelete="CASCADE"),
            primary_key=True,
        ),
        sa.Column("asset_id", sa.Uuid(), sa.ForeignKey("media_assets.id"), primary_key=True),
    )
    op.create_index("ix_scheduled_media_asset", "scheduled_media", ["asset_id"])
    op.execute("""
        INSERT INTO scheduled_media (scheduled_id, asset_id)
        SELECT DISTINCT s.id, a.id
        FROM scheduled_messages s
        CROSS JOIN LATERAL jsonb_array_elements(s.payload->'blocks') b
        JOIN media_assets a ON a.id::text = b->>'assetId'
        WHERE s.status = 'pending' AND b->>'type' = 'media'
          AND s.conversation_id = a.conversation_id AND s.sender_id = a.owner_id
    """)


def downgrade() -> None:
    op.drop_table("scheduled_media")
    op.drop_index("ix_scheduled_messages_author", table_name="scheduled_messages")
    for name in ("message_id", "error_code", "retry_at", "attempts", "revision"):
        op.drop_column("scheduled_messages", name)
