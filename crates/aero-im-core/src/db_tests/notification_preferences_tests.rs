use super::*;

#[tokio::test]
#[ignore = "requires migrated disposable PostgreSQL"]
async fn explicit_room_levels_filter_real_notification_candidates_without_muting_messages() {
    let pool = pool();
    let (svc, _bus) = notification_service(pool.clone(), false);
    let (members, room) = group_room(&pool, &svc, "room-prefs-ui", 3).await;
    let (alice, bob, carol) = (&members[0], &members[1], &members[2]);
    let prefs = NotificationPrefsRepo::new(pool.clone());
    prefs
        .set_level_authorized(bob.id, room, "none")
        .await
        .unwrap();
    let muted_level = svc
        .send_message(
            alice.id,
            room,
            vec![Block::text("@everyone room-level none")],
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        count_notifications(&pool, muted_level.id, Some(bob.id)).await,
        0,
        "explicit none must actually suppress a mention, not only save configuration"
    );
    assert_eq!(
        count_notifications(&pool, muted_level.id, Some(carol.id)).await,
        1
    );
    assert!(
        svc.messages.get(muted_level.id).await.unwrap().is_some(),
        "notification preferences never erase or hide room messages"
    );
    let root = svc
        .send_message(bob.id, room, vec![Block::text("root")], None, None)
        .await
        .unwrap();
    prefs
        .set_level_authorized(bob.id, room, "mentions")
        .await
        .unwrap();
    let reply = svc
        .send_message(
            alice.id,
            room,
            vec![Block::text("plain reply")],
            Some(root.id),
            None,
        )
        .await
        .unwrap();
    assert_eq!(count_notifications(&pool, reply.id, Some(bob.id)).await, 0);
    let mentioned = svc
        .send_message(
            alice.id,
            room,
            vec![
                Block::text("explicit mention reply"),
                Block::Mention {
                    participant: bob.id,
                },
            ],
            Some(root.id),
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        count_notifications(&pool, mentioned.id, Some(bob.id)).await,
        1
    );
    prefs
        .set_level_authorized(bob.id, room, "all")
        .await
        .unwrap();
    let plain = svc
        .send_message(
            alice.id,
            room,
            vec![Block::text("plain reply restored")],
            Some(root.id),
            None,
        )
        .await
        .unwrap();
    assert_eq!(count_notifications(&pool, plain.id, Some(bob.id)).await, 1);
    prefs.mute_authorized(bob.id, room).await.unwrap();
    let silent = svc
        .send_message(
            alice.id,
            room,
            vec![Block::Mention {
                participant: bob.id,
            }],
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(
        count_notifications(&pool, silent.id, Some(bob.id)).await,
        0,
        "independent room mute wins even with explicit all"
    );
    prefs.unmute_authorized(bob.id, room).await.unwrap();
    prefs
        .set_dnd_authorized(bob.id, Some(0), Some(1440))
        .await
        .unwrap();
    let dnd = svc
        .send_message(
            alice.id,
            room,
            vec![Block::Mention {
                participant: bob.id,
            }],
            None,
            None,
        )
        .await
        .unwrap();
    assert_eq!(count_notifications(&pool, dnd.id, Some(bob.id)).await, 0);
}
