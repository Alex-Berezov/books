import { SeoPlacementDto } from './seo-placement.dto';

/**
 * Перенос, исключение или возврат одного запроса. Любая правка редактора закрепляет строку
 * (`editorLocked`, п.12): пересборка её раздел больше не трогает.
 */
export class UpdateSeoKeywordDto extends SeoPlacementDto {}
