from fastapi import APIRouter

from . import desk, itsm

router = APIRouter()
router.include_router(itsm.router)
router.include_router(desk.router)

__all__ = ["router"]
