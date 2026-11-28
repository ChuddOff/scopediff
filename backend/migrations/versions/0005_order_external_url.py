"""Store an optional external order URL."""

import sqlalchemy as sa
from alembic import op

revision = "0005_order_external_url"
down_revision = "0004_public_approval"
branch_labels = None
depends_on = None


def upgrade() -> None:
    op.add_column("orders", sa.Column("external_url", sa.String(2048), nullable=True))


def downgrade() -> None:
    op.drop_column("orders", "external_url")
