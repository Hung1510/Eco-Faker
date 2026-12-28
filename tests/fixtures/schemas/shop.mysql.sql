# mysqldump-style shop schema
/*!40101 SET NAMES utf8mb4 */;
CREATE TABLE `customers` (
  `id` int unsigned NOT NULL AUTO_INCREMENT,
  `email` varchar(100) NOT NULL COMMENT 'login; must be unique',
  `name` varchar(50) DEFAULT NULL,
  `country_code` char(2) CHARACTER SET ascii NOT NULL,
  `is_active` tinyint(1) NOT NULL DEFAULT '1',
  `loyalty` enum('none','silver','it''s gold') NOT NULL DEFAULT 'none',
  `prefs` set('sms','email') DEFAULT NULL,
  `birth_year` year DEFAULT NULL,
  `created_at` timestamp NOT NULL DEFAULT CURRENT_TIMESTAMP,
  `updated_at` datetime DEFAULT NULL ON UPDATE CURRENT_TIMESTAMP,
  PRIMARY KEY (`id`),
  UNIQUE KEY `uq_email` (`email`),
  KEY `idx_country` (`country_code`)
) ENGINE=InnoDB AUTO_INCREMENT=5 DEFAULT CHARSET=utf8mb4;

CREATE TABLE `categories` (
  `id` smallint unsigned NOT NULL AUTO_INCREMENT PRIMARY KEY,
  `parent_id` smallint unsigned DEFAULT NULL,
  `name` varchar(30) NOT NULL UNIQUE,
  `key` varchar(20) NOT NULL,
  CONSTRAINT `fk_parent` FOREIGN KEY (`parent_id`) REFERENCES `categories` (`id`) ON DELETE SET NULL
) ENGINE=InnoDB;

CREATE TABLE `products` (
  `sku` varchar(12) NOT NULL,
  `category_id` smallint unsigned NOT NULL,
  `name` varchar(120) NOT NULL,
  `price` decimal(8,2) unsigned NOT NULL,
  `attributes` json DEFAULT NULL,
  `thumb` binary(16) DEFAULT NULL,
  `weight` double DEFAULT NULL,
  PRIMARY KEY (`sku`),
  CONSTRAINT `fk_cat` FOREIGN KEY (`category_id`) REFERENCES `categories` (`id`),
  CONSTRAINT `chk_price` CHECK ((`price` between 1 and 900))
) ENGINE=InnoDB;

CREATE TABLE `orders` (
  `id` bigint NOT NULL AUTO_INCREMENT,
  `customer_id` int unsigned NOT NULL,
  `status` varchar(12) NOT NULL,
  `placed_at` datetime NOT NULL,
  `shipped_at` datetime DEFAULT NULL,
  PRIMARY KEY (`id`),
  CONSTRAINT `fk_customer` FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`),
  CONSTRAINT `chk_status` CHECK ((`status` in (_utf8mb4'placed',_utf8mb4'shipped')))
) ENGINE=InnoDB;

CREATE TABLE `order_items` (
  `order_id` bigint NOT NULL,
  `product_sku` varchar(12) NOT NULL,
  `quantity` tinyint unsigned NOT NULL,
  `note` text,
  PRIMARY KEY (`order_id`,`product_sku`),
  CONSTRAINT `fk_order` FOREIGN KEY (`order_id`) REFERENCES `orders` (`id`) ON DELETE CASCADE,
  CONSTRAINT `fk_product` FOREIGN KEY (`product_sku`) REFERENCES `products` (`sku`)
) ENGINE=InnoDB;

CREATE TABLE `reviews` (
  `id` int NOT NULL AUTO_INCREMENT,
  `customer_id` int unsigned NOT NULL,
  `product_sku` varchar(12) NOT NULL,
  `rating` tinyint NOT NULL CHECK (`rating` >= 1 and `rating` <= 5),
  `body` varchar(2000) DEFAULT NULL,
  PRIMARY KEY (`id`),
  UNIQUE KEY `one_each` (`customer_id`,`product_sku`),
  FOREIGN KEY (`customer_id`) REFERENCES `customers` (`id`),
  FOREIGN KEY (`product_sku`) REFERENCES `products` (`sku`)
) ENGINE=InnoDB;
