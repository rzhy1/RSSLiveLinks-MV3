use serde::{Deserialize, Serialize};
use std::collections::HashSet;

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkItem {
    pub bookmark_id: Option<String>,
    #[serde(default)]
    pub added: bool,
    #[serde(default)]
    pub moved: bool,
    #[serde(default)]
    pub modified: bool,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct BookmarkNode {
    pub id: String,
    #[serde(default)]
    pub title: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkAction {
    pub kind: String,
    pub bookmark_id: Option<String>,
    pub index: Option<usize>,
    pub title: Option<String>,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BookmarkPlan {
    pub to_do: usize,
    pub creates: usize,
    pub moves: usize,
    pub updates: usize,
    pub deletes: usize,
    pub actions: Vec<BookmarkAction>,
}

/// Computes the bookmark operations while leaving all Chrome bookmark API calls in JavaScript.
pub fn plan_bookmark_updates(items: &[BookmarkItem], bookmarks: &[BookmarkNode]) -> BookmarkPlan {
    let item_ids: HashSet<&str> = items
        .iter()
        .filter_map(|item| item.bookmark_id.as_deref())
        .collect();
    let mut folder_ids: HashSet<&str> = HashSet::new();
    let mut deleted = Vec::new();

    for bookmark in bookmarks {
        if item_ids.contains(bookmark.id.as_str()) {
            folder_ids.insert(bookmark.id.as_str());
        } else {
            deleted.push(bookmark);
        }
    }

    let mut plan = BookmarkPlan::default();
    for (index, item) in items.iter().enumerate() {
        let exists_in_folder = item.bookmark_id.as_deref()
            .is_some_and(|id| folder_ids.contains(id));
        if item.added || item.bookmark_id.is_none() || !exists_in_folder {
            plan.creates += 1;
            plan.actions.push(BookmarkAction {
                kind: "create".into(),
                bookmark_id: None,
                index: Some(index),
                title: Some(item.title.clone()),
            });
        } else {
            if item.moved {
                plan.moves += 1;
                plan.actions.push(BookmarkAction {
                    kind: "move".into(),
                    bookmark_id: item.bookmark_id.clone(),
                    index: Some(index),
                    title: None,
                });
            }
            if item.modified {
                plan.updates += 1;
                plan.actions.push(BookmarkAction {
                    kind: "update".into(),
                    bookmark_id: item.bookmark_id.clone(),
                    index: None,
                    title: Some(item.title.clone()),
                });
            }
        }
    }

    for bookmark in deleted {
        plan.deletes += 1;
        plan.actions.push(BookmarkAction {
            kind: "delete".into(),
            bookmark_id: Some(bookmark.id.clone()),
            index: None,
            title: None,
        });
    }
    plan.to_do = plan.creates + plan.moves + plan.updates + plan.deletes;
    plan
}

#[cfg(test)]
mod tests {
    use super::{plan_bookmark_updates, BookmarkItem, BookmarkNode};

    #[test]
    fn plans_create_move_update_and_delete_in_existing_execution_order() {
        let items = vec![
            BookmarkItem { bookmark_id: Some("a".into()), moved: true, modified: true, title: "A".into(), ..Default::default() },
            BookmarkItem { bookmark_id: None, added: true, title: "New".into(), ..Default::default() },
            BookmarkItem { bookmark_id: Some("gone".into()), title: "Missing".into(), ..Default::default() },
        ];
        let bookmarks = vec![
            BookmarkNode { id: "a".into(), title: "A old".into() },
            BookmarkNode { id: "orphan".into(), title: "Orphan".into() },
        ];
        let plan = plan_bookmark_updates(&items, &bookmarks);
        assert_eq!(plan.to_do, 5);
        assert_eq!((plan.creates, plan.moves, plan.updates, plan.deletes), (2, 1, 1, 1));
        assert_eq!(
            plan.actions.iter().map(|action| action.kind.as_str()).collect::<Vec<_>>(),
            vec!["move", "update", "create", "create", "delete"]
        );
    }

    #[test]
    fn unchanged_folder_produces_an_empty_plan() {
        let items = vec![BookmarkItem { bookmark_id: Some("id".into()), title: "Title".into(), ..Default::default() }];
        let bookmarks = vec![BookmarkNode { id: "id".into(), title: "Title".into() }];
        let plan = plan_bookmark_updates(&items, &bookmarks);
        assert_eq!(plan.to_do, 0);
        assert!(plan.actions.is_empty());
    }
}
