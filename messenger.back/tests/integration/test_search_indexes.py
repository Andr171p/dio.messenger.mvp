from uuid import uuid4

import pytest
from sqlalchemy import text

from src.application.search.criteria import build_org_wide_criteria
from src.infra.database.repositories.search import SqlAlchemyMessageSearchRepository

from .helpers import seed_conversation, seed_membership, seed_message

pytestmark = pytest.mark.integration


@pytest.mark.parametrize(
    ("query", "body"),
    [
        ("машинами", "Во дворе стояла красная машина около забора"),
        ("ТРОП", "Встречаемся у метрополитена вечером"),
        ("integrationn", "integration"),
        ("%%%", "скидка %%% сегодня"),
        ("___", "код ___ получен"),
        (r"\/%", r"путь \/% указан"),
    ],
)
async def test_search_preserves_matches_and_history(db_session, query, body):
    conversation = await seed_conversation(db_session)
    viewer = await seed_membership(db_session, conversation=conversation, history_from_seq=2)
    for seq, content in enumerate([body, body, "постороннее сообщение"], start=1):
        await seed_message(
            db_session,
            conversation=conversation,
            sender_id=viewer.principal_id,
            created_seq=seq,
            text=content,
        )

    criteria = build_org_wide_criteria(
        organization_id=conversation.organization_id, principal_id=viewer.principal_id, query=query
    )
    hits = await SqlAlchemyMessageSearchRepository(db_session).search(criteria)
    assert [hit.created_seq for hit in hits] == [2]


async def test_search_index_paths_are_available(db_session):
    # Test eligibility, independent of whether a tiny fixture warrants an index scan.
    await db_session.execute(text("SET LOCAL enable_seqscan = off"))
    scope = await db_session.execute(
        text("EXPLAIN SELECT id FROM messages WHERE deleted_at IS NULL AND organization_id = :org"),
        {"org": uuid4()},
    )
    assert "ix_messages_live_org" in "\n".join(scope.scalars())

    matches = await db_session.execute(
        text(
            """
            EXPLAIN SELECT id FROM messages
            WHERE search_vector @@ websearch_to_tsquery('russian', 'поиск')
               OR search_text % 'поиск'
               OR search_text ILIKE '%поиск%' ESCAPE '/'
            """
        )
    )
    plan = "\n".join(matches.scalars())
    assert "ix_messages_search_vector_gin" in plan
    assert "ix_messages_search_text_trgm" in plan
